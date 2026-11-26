// Deterministic mock of the Sorsa API v3 and the Wayback Machine, shaped after
// the documented response models. Used by the test suite and `npm run demo`.

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Date -> X format "Tue Nov 17 20:23:27 +0000 2026" */
export function xDate(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${DAYS[d.getUTCDay()]} ${MONTHS[d.getUTCMonth()]} ${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} +0000 ${d.getUTCFullYear()}`;
}

// Snowflake-like IDs that sort with time, kept as strings (beyond JS safe integers).
function tweetId(date, seq) {
  const ms = BigInt(date.getTime() - 1288834974657);
  return ((ms << 22n) + BigInt(seq)).toString();
}

function encodeCursor(o) { return Buffer.from(JSON.stringify(o)).toString('base64url'); }
function decodeCursor(c) { try { return JSON.parse(Buffer.from(String(c), 'base64url').toString('utf8')); } catch { return null; } }

export function createUpstreamMock(opts = {}) {
  const cfg = {
    apiKey: 'test-key',
    username: 'archive_demo',
    userId: '2244994945',
    displayName: 'Archive Demo',
    formerHandle: 'OldDemoHandle',
    accountCreated: new Date(Date.UTC(2014, 5, 2, 9, 0, 0)),
    pageSize: 20,
    protectedAccount: false,
    // posts per month for months between June 2014 and March 2017
    postsPerMonth: (y, m) => 6 + ((y * 7 + m * 5) % 23),
    endlessSearch: false,        // keeps returning new cursors with no data (budget tests)
    failures: [],                // [{ path, onCall, status, times }]
    ...opts,
  };
  const user = {
    id: cfg.userId, username: cfg.username, display_name: cfg.displayName, description: 'Mock account',
    location: '', profile_image_url: '', profile_background_image_url: '', followers_count: 1200,
    followings_count: 300, tweets_count: 900, favourites_count: 10, media_count: 5, verified: false,
    protected: cfg.protectedAccount, can_dm: false, possibly_sensitive: false,
    created_at: xDate(cfg.accountCreated), bio_urls: [], pinned_tweet_ids: [],
  };
  const other = { ...user, id: '999', username: 'someone_else', display_name: 'Someone Else', protected: false };

  // Build the account's timeline
  const tweets = [];
  const dates = new Map();
  let seq = 0;
  for (let y = 2014; y <= 2017; y += 1) {
    for (let m = 0; m < 12; m += 1) {
      if (y === 2014 && m < 5) continue;
      if (y === 2017 && m > 2) break;
      const n = cfg.postsPerMonth(y, m);
      for (let i = 0; i < n; i += 1) {
        const day = 1 + ((i * 3) % 28);
        const d = new Date(Date.UTC(y, m, day, (i * 5) % 24, (i * 11) % 60, (i * 17) % 60));
        const id = tweetId(d, seq += 1);
        const kind = i % 9 === 4 ? 'reply' : i % 11 === 7 ? 'quote' : i % 13 === 5 ? 'retweet' : 'post';
        const t = {
          id, full_text: `Mock ${kind} ${i + 1} for ${MONTHS[m]} ${y}, "quoted", with comma`, created_at: xDate(d),
          lang: 'en', conversation_id_str: id, likes_count: i * 2, retweet_count: i, reply_count: i % 4,
          quote_count: i % 3, view_count: 0, bookmark_count: 0, is_reply: kind === 'reply',
          is_quote_status: kind === 'quote', is_replies_limited: false, made_with_ai: false, paid_partnership: false,
          in_reply_to_tweet_id: kind === 'reply' ? '20' : null, in_reply_to_username: kind === 'reply' ? 'friend' : null,
          user, entities: [],
        };
        if (kind === 'quote') t.quoted_status = { id: '1111', full_text: 'Original quoted text', created_at: xDate(d), user: other };
        if (kind === 'retweet') {
          t.full_text = `RT @someone_else: Reposted text ${i}`;
          t.retweeted_status = { id: '2222' + i, full_text: `Reposted text ${i}`, created_at: xDate(d), user: other };
        }
        tweets.push(t);
        dates.set(id, d);
      }
    }
  }
  // A recent pinned post at the top of the timeline and a modern post
  const pinnedDate = new Date(Date.UTC(2014, 6, 1, 12));
  const pinned = { ...tweets[0], id: tweetId(pinnedDate, 999999), full_text: 'Pinned post', created_at: xDate(pinnedDate) };
  user.pinned_tweet_ids = [pinned.id];
  tweets.sort((a, b) => (BigInt(b.id) > BigInt(a.id) ? 1 : -1));

  const state = { calls: [], callCounts: {} };

  function maybeFail(path) {
    state.callCounts[path] = (state.callCounts[path] || 0) + 1;
    for (const f of cfg.failures) {
      if (f.path !== path) continue;
      const remaining = f.times ?? 1;
      if (state.callCounts[path] >= f.onCall && (f._used || 0) < remaining) {
        f._used = (f._used || 0) + 1;
        return f.status;
      }
    }
    return null;
  }

  function json(status, obj) {
    return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });
  }

  function parseSearch(query) {
    const get = (k) => (query.match(new RegExp(`${k}:(\\S+)`)) || [])[1];
    return {
      from: get('from'), since: get('since'), until: get('until'),
      noReplies: /-filter:replies/.test(query), withRetweets: /include:nativeretweets/.test(query),
    };
  }

  function page(list, cursor, extra = {}) {
    const c = cursor ? decodeCursor(cursor) : { o: 0 };
    const offset = c ? c.o : 0;
    const slice = list.slice(offset, offset + cfg.pageSize);
    // Repeat the previous page's last item to exercise de-duplication.
    if (offset > 0 && list[offset - 1]) slice.unshift(list[offset - 1]);
    const nextOffset = offset + cfg.pageSize;
    return { tweets: slice, next_cursor: nextOffset < list.length ? encodeCursor({ o: nextOffset, ...extra }) : null };
  }

  async function sorsa(url, init) {
    const u = new URL(url);
    const path = u.pathname.replace(/^\/v3/, '');
    const key = init?.headers?.ApiKey ?? init?.headers?.apikey;
    let body = null;
    if (init?.body) body = JSON.parse(init.body);
    state.calls.push({ path, method: init?.method || 'GET', query: Object.fromEntries(u.searchParams), body, key });
    if (key !== cfg.apiKey) return json(401, { message: 'invalid api key' });
    const failStatus = maybeFail(path);
    if (failStatus) return json(failStatus, { message: `mock failure ${failStatus}` });

    if (path === '/info') {
      const name = u.searchParams.get('username');
      if (name && name.toLowerCase() !== cfg.username.toLowerCase()) return json(404, { message: 'user not found' });
      return json(200, user);
    }
    if (path === '/about') {
      return json(200, {
        country: 'Unknown', username_change_count: 1, last_username_change_at: '2017-06-10T00:00:00Z',
        is_blue_verified: false, premium_start_at: null, source: 'Web', affiliate_username: null,
      });
    }
    if (path === '/search-tweets') {
      if (!body || typeof body.query !== 'string') return json(400, { message: 'query required' });
      const q = parseSearch(body.query);
      if (cfg.endlessSearch) {
        // Never-ending pagination: every page has one new post inside the window.
        const c = body.next_cursor ? decodeCursor(body.next_cursor) : { n: 0 };
        const n = (c?.n || 0) + 1;
        const d = new Date(`${q.since}T12:00:00Z`);
        const t = { ...tweets[0], id: tweetId(d, 500000 + state.calls.length), created_at: xDate(d), retweeted_status: undefined, quoted_status: undefined, is_reply: false, is_quote_status: false, in_reply_to_tweet_id: null };
        return json(200, { tweets: [t], next_cursor: encodeCursor({ n }) });
      }
      if (!q.from || q.from.toLowerCase() !== cfg.username.toLowerCase()) return json(200, { tweets: [], next_cursor: null });
      const since = q.since ? new Date(`${q.since}T00:00:00Z`) : new Date(0);
      const until = q.until ? new Date(`${q.until}T00:00:00Z`) : new Date(8.64e15);
      const list = tweets.filter((t) => {
        const d = dates.get(t.id);
        if (!(d >= since && d < until)) return false;
        if (q.noReplies && t.is_reply) return false;
        if (!q.withRetweets && t.retweeted_status) return false;
        return true;
      });
      // An unrelated account's post leaks into the first page, as real search occasionally does.
      if (!body.next_cursor && list.length) {
        const intruder = { ...list[0], id: '777' + list[0].id.slice(3), user: other, full_text: 'Not from this account' };
        const p = page(list, null);
        p.tweets.push(intruder);
        return json(200, p);
      }
      return json(200, page(list, body.next_cursor));
    }
    if (path === '/user-tweets') {
      if (!body || (!body.user_id && !body.username && !body.user_link)) return json(400, { message: 'user required' });
      let list = tweets.filter((t) => body.with_replies || !t.is_reply);
      list = [pinned, ...list];
      return json(200, page(list, body.next_cursor));
    }
    if (path === '/key-usage-info') {
      return json(200, { key_requests: 100, remaining_requests: 90, total_requests: 10, valid_until: '2027-01-01T00:00:00Z' });
    }
    return json(404, { message: 'not found' });
  }

  // ---- Wayback Machine ----
  const intentCaptures = ['20140801000000', '20150115000000', '20151201000000', '20160620000000', '20170101000000', '20171001000000', '20190301000000'];
  function capturesFor(original) {
    const lower = original.toLowerCase();
    if (lower.includes(`intent/user?user_id=${cfg.userId}`)) {
      return intentCaptures.map((ts) => [ts, `https://twitter.com/intent/user?user_id=${cfg.userId}`, ts === '20151201000000' ? '200' : '302', 'text/html']);
    }
    if (lower === `twitter.com/${cfg.formerHandle.toLowerCase()}`) {
      return [['20140901000000', `https://twitter.com/${cfg.formerHandle}`, '200'], ['20170401000000', `https://twitter.com/${cfg.formerHandle}`, '200']];
    }
    if (lower === `twitter.com/${cfg.username.toLowerCase()}`) {
      return [['20120101000000', `https://twitter.com/${cfg.username}`, '200'], ['20240101000000', `https://twitter.com/${cfg.username}`, '200']];
    }
    return [];
  }

  async function wayback(url, init) {
    const u = new URL(url);
    state.calls.push({ path: `wayback:${u.pathname}`, url });
    if (u.pathname === '/cdx/search/cdx') {
      const target = u.searchParams.get('url');
      const fl = (u.searchParams.get('fl') || 'timestamp,original,statuscode,mimetype').split(',');
      const rows = capturesFor(target);
      if (!rows.length) return new Response('[]', { status: 200 });
      const all = ['timestamp', 'original', 'statuscode', 'mimetype'];
      const out = [fl, ...rows.map((r) => fl.map((f) => r[all.indexOf(f)]))];
      return new Response(JSON.stringify(out), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    const m = (u.pathname + u.search).match(/^\/web\/(\d{14})id_\/(.+)$/);
    if (m) {
      const [, ts, target] = m;
      if (/intent\/user/.test(target)) {
        if (ts === '20151201000000') {
          return new Response(`<html><head><link rel="canonical" href="https://twitter.com/${cfg.formerHandle}"></head></html>`,
            { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
        }
        if (ts === '20160620000000') { // nearest-capture hop to the same URL
          return new Response(null, { status: 302, headers: { Location: `https://web.archive.org/web/20160621000000id_/${target}` } });
        }
        const handle = ts < '20170610000000' || ts === '20160621000000' ? cfg.formerHandle : cfg.username;
        return new Response(null, { status: 302, headers: { Location: `https://web.archive.org/web/${ts}id_/https://twitter.com/${handle}` } });
      }
      return new Response('not archived', { status: 404 });
    }
    return new Response('not found', { status: 404 });
  }

  async function fetchMock(url, init = {}) {
    const host = new URL(url).host;
    if (host === 'api.sorsa.io') return sorsa(url, init);
    if (host === 'web.archive.org') return wayback(url, init);
    throw new TypeError(`fetch failed: unmocked host ${host}`);
  }

  return { fetch: fetchMock, state, cfg, user, tweets, pinned };
}
