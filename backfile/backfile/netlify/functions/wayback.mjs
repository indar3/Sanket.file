// Netlify Function: read-only access to the Internet Archive's Wayback Machine for
// username-history research. Restricted to twitter.com / x.com URLs.
//   action "cdx":     queries the CDX index (https://web.archive.org/cdx/search/cdx)
//   action "resolve": reads one archived capture (raw "id_" replay) and extracts the handle

export const CDX_ENDPOINT = 'https://web.archive.org/cdx/search/cdx';
const USER_AGENT = 'x-history-research/1.0 (+https://www.netlify.com; Netlify Function)';
const DEADLINE_MS = 9000;
const MAX_HTML_BYTES = 1_500_000;

const HEADERS = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
const reply = (statusCode, obj) => ({ statusCode, headers: HEADERS, body: JSON.stringify(obj) });

export const RESERVED = new Set([
  'i', 'intent', 'account', 'home', 'login', 'logout', 'signup', 'search', 'explore', 'hashtag',
  'settings', 'share', 'messages', 'notifications', 'compose', 'tos', 'privacy', 'about', 'download',
  'oauth', 'web', 'status', 'statuses', 'mobile', 'who_to_follow', 'welcome', 'help', 'jobs',
  'following', 'followers', 'lists', 'session', 'sessions', 'twitter', 'x',
]);

const TWITTER_URL_RE = /^(?:https?:\/\/)?(?:www\.|mobile\.)?(?:twitter|x)\.com\//i;

export function isTwitterUrl(u) {
  return typeof u === 'string' && u.length <= 300 && TWITTER_URL_RE.test(u) && !/[\s<>"]/.test(u);
}

/** Handle from a profile URL such as https://twitter.com/jack or http://twitter.com/#!/jack */
export function handleFromUrl(u) {
  if (typeof u !== 'string') return null;
  const m = u.match(/(?:twitter|x)\.com(?::\d+)?\/(?:#!\/)?@?([A-Za-z0-9_]{1,15})(?=$|[/?#])/i);
  if (!m) return null;
  return RESERVED.has(m[1].toLowerCase()) ? null : m[1];
}

/** Handle from archived profile/intent HTML, most specific markers first. */
export function handleFromHtml(html) {
  if (typeof html !== 'string') return null;
  const patterns = [
    [/<link[^>]+rel=["']canonical["'][^>]+href=["']https?:\/\/(?:www\.|mobile\.)?(?:twitter|x)\.com\/@?([A-Za-z0-9_]{1,15})["'/?]/i, 'canonical link'],
    [/<meta[^>]+property=["']og:url["'][^>]+content=["']https?:\/\/(?:www\.|mobile\.)?(?:twitter|x)\.com\/@?([A-Za-z0-9_]{1,15})["'/?]/i, 'og:url'],
    [/twitter:\/\/user\?screen_name=([A-Za-z0-9_]{1,15})/i, 'app link'],
    [/<span class=["']nickname["']>\s*@([A-Za-z0-9_]{1,15})/i, 'profile card'],
    [/class=["'][^"']*ProfileHeaderCard-screennameLink[^"']*["'][^>]*href=["']\/([A-Za-z0-9_]{1,15})["']/i, 'profile header'],
    [/"screen_name"\s*:\s*"([A-Za-z0-9_]{1,15})"/, 'embedded data'],
  ];
  for (const [re, method] of patterns) {
    const m = html.match(re);
    if (m && !RESERVED.has(m[1].toLowerCase())) return { handle: m[1], method };
  }
  return null;
}

/** Parses "https://web.archive.org/web/20150101000000id_/https://twitter.com/x" */
export function parseWaybackUrl(u) {
  const m = String(u).match(/\/web\/(\d{1,14})(?:[a-z]{2}_)?\/(.+)$/i);
  return m ? { timestamp: m[1], target: m[2] } : null;
}

function sameTarget(a, b) {
  const norm = (s) => String(s).replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/:80\//, '/').replace(/\/$/, '').toLowerCase();
  return norm(a) === norm(b);
}

const CDX_PARAM_RULES = {
  url: (v) => isTwitterUrl(v),
  matchType: (v) => ['exact', 'prefix'].includes(v),
  fl: (v) => /^[a-z,]{1,80}$/.test(v),
  filter: (v) => /^!?[a-z]+:[\w\[\].*|!-]{1,40}$/.test(v),
  collapse: (v) => /^[a-z]+(?::\d{1,2})?$/.test(v),
  limit: (v) => /^\d{1,4}$/.test(v) && Number(v) <= 2000,
  from: (v) => /^\d{4,14}$/.test(v),
  to: (v) => /^\d{4,14}$/.test(v),
};

async function readLimited(res, maxBytes) {
  if (!res.body || typeof res.body.getReader !== 'function') return (await res.text()).slice(0, maxBytes);
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
    if (size >= maxBytes) { try { await reader.cancel(); } catch { /* ignore */ } break; }
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(Buffer.concat(chunks.map((c) => Buffer.from(c))));
}

async function doCdx(params, deadline) {
  const qs = new URLSearchParams({ output: 'json' });
  for (const [k, v] of Object.entries(params || {})) {
    const rule = CDX_PARAM_RULES[k];
    if (!rule) continue;
    const val = String(v);
    if (!rule(val)) return reply(400, { error: `Invalid CDX parameter: ${k}` });
    qs.set(k, val);
  }
  if (!qs.get('url')) return reply(400, { error: 'A twitter.com or x.com URL is required.' });
  const res = await fetch(`${CDX_ENDPOINT}?${qs}`, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
    signal: AbortSignal.timeout(Math.max(1000, deadline - Date.now())),
  });
  if (!res.ok) return reply(502, { error: `Wayback CDX returned HTTP ${res.status}` });
  const text = (await res.text()).trim();
  if (!text) return reply(200, { rows: [] });
  let arr;
  try { arr = JSON.parse(text); } catch { return reply(502, { error: 'Wayback CDX returned invalid JSON.' }); }
  if (!Array.isArray(arr) || arr.length < 2) return reply(200, { rows: [] });
  const [head, ...data] = arr;
  const rows = data.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i]])));
  return reply(200, { rows });
}

async function doResolve(timestamp, url, deadline) {
  if (!/^\d{14}$/.test(String(timestamp))) return reply(400, { error: 'timestamp must be 14 digits.' });
  if (!isTwitterUrl(url)) return reply(400, { error: 'Only twitter.com and x.com URLs can be resolved.' });
  let ts = String(timestamp);
  const target = /^https?:\/\//i.test(url) ? url : `http://${url}`;

  for (let hop = 0; hop < 4; hop += 1) {
    const remaining = deadline - Date.now();
    if (remaining < 800) return reply(504, { error: 'The archive did not respond in time.' });
    const res = await fetch(`https://web.archive.org/web/${ts}id_/${target}`, {
      redirect: 'manual',
      headers: { 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(remaining),
    });

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) return reply(200, { kind: 'redirect', handle: null, method: 'redirect without location' });
      const abs = new URL(loc, 'https://web.archive.org/').toString();
      const parsed = parseWaybackUrl(abs);
      const next = parsed ? parsed.target : abs;
      if (parsed && sameTarget(next, target)) { ts = parsed.timestamp.padEnd(14, '0'); continue; } // nearest-capture hop
      const handle = handleFromUrl(next);
      return reply(200, { kind: 'redirect', handle, method: 'archived redirect', target: next, captureTimestamp: ts });
    }

    if (res.status === 200) {
      const type = res.headers.get('content-type') || '';
      if (!/html/i.test(type)) return reply(200, { kind: 'page', handle: null, method: `non-HTML capture (${type})` });
      const html = await readLimited(res, MAX_HTML_BYTES);
      const found = handleFromHtml(html);
      return reply(200, {
        kind: 'page', handle: found ? found.handle : null,
        method: found ? `archived page (${found.method})` : 'archived page (no handle found)', captureTimestamp: ts,
      });
    }
    return reply(200, { kind: 'unavailable', handle: null, method: `archive returned HTTP ${res.status}` });
  }
  return reply(200, { kind: 'unavailable', handle: null, method: 'too many archive redirects' });
}

export async function handler(event) {
  if (event.httpMethod !== 'POST') return reply(405, { error: 'Use POST.' });
  let payload;
  try {
    const raw = event.isBase64Encoded ? Buffer.from(event.body || '', 'base64').toString('utf8') : (event.body || '');
    if (raw.length > 5000) return reply(413, { error: 'Request too large.' });
    payload = JSON.parse(raw);
  } catch {
    return reply(400, { error: 'Request body must be JSON.' });
  }
  const deadline = Date.now() + DEADLINE_MS;
  try {
    if (payload?.action === 'cdx') return await doCdx(payload.params, deadline);
    if (payload?.action === 'resolve') return await doResolve(payload.timestamp, payload.url, deadline);
    return reply(400, { error: 'Unknown action.' });
  } catch (err) {
    const timedOut = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
    return reply(timedOut ? 504 : 502, { error: timedOut ? 'The archive did not respond in time.' : 'Could not reach the archive.' });
  }
}
