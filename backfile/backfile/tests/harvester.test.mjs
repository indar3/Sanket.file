import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { SorsaClient, RequestBudget } from '../public/js/sorsa-client.js';
import { Harvester, STATUS } from '../public/js/harvester.js';
import { createUpstreamMock } from './mocks/upstream-mock.mjs';
import { installUpstream, createProxyFetch } from './mocks/proxy-fetch.mjs';

let restore;
afterEach(() => restore && restore());

const DEFAULTS = { handle: 'archive_demo', startDate: '2015-01-01', endDate: '2016-12-31', mode: 'search', monthly: true, includeReplies: true, includeRetweets: false };

function make({ mockOpts = {}, settings = {}, max = 100, key = 'test-key', onEvent } = {}) {
  const mock = createUpstreamMock(mockOpts);
  restore = installUpstream(mock);
  const budget = new RequestBudget(max);
  const client = new SorsaClient({ apiKey: key, budget, fetchImpl: createProxyFetch(), sleepImpl: async () => {} });
  const events = [];
  const h = new Harvester({ client, budget, settings: { ...DEFAULTS, ...settings }, onEvent: (type, p) => { events.push(type); if (onEvent) onEvent(type, p); } });
  return { mock, budget, client, h, events };
}

function expectedIds(mock, { start = '2015-01-01', end = '2016-12-31', replies = true, retweets = false } = {}) {
  const s = new Date(`${start}T00:00:00Z`); const e = new Date(`${end}T23:59:59.999Z`);
  return new Set(mock.tweets.filter((t) => {
    const d = new Date(t.created_at.replace(/^\w+ (\w+) (\d+) ([\d:]+) \+0000 (\d+)$/, '$1 $2 $4 $3 UTC'));
    if (!(d >= s && d <= e)) return false;
    if (!replies && t.is_reply) return false;
    if (!retweets && t.retweeted_status) return false;
    return true;
  }).map((t) => t.id));
}

test('monthly search collects every post in range, de-duplicated and filtered', async () => {
  const { h, mock, budget } = make();
  await h.run();
  assert.equal(h.status, STATUS.FINISHED);
  assert.equal(h.finishReason, 'complete');
  const want = expectedIds(mock);
  assert.equal(h.tweets.size, want.size);
  for (const id of want) assert.ok(h.tweets.has(id), id);
  assert.ok(h.duplicates > 0, 'mock repeats items across pages');
  assert.ok(![...h.tweets.values()].some((t) => t.username !== 'archive_demo'));
  assert.ok(budget.used <= 100);
  assert.equal(h.windowsDone, 24);
  // first call resolves the profile; search calls use the documented body
  const searches = mock.state.calls.filter((c) => c.path === '/search-tweets');
  assert.equal(mock.state.calls[0].path, '/info');
  assert.equal(searches[0].body.order, 'latest');
  assert.match(searches[0].body.query, /^from:archive_demo since:2015-01-01 until:2015-02-01$/);
  assert.ok(searches.some((c) => typeof c.body.next_cursor === 'string'));
});

test('records carry timestamps, text and original URLs', async () => {
  const { h } = make({ settings: { startDate: '2015-03-01', endDate: '2015-03-31' } });
  await h.run();
  const t = h.tweetList[0];
  assert.match(t.created_at, /^2015-03-\d\dT/);
  assert.equal(t.url, `https://x.com/archive_demo/status/${t.id}`);
  assert.equal(typeof t.text, 'string');
  const quote = h.tweetList.find((x) => x.type === 'quote');
  assert.ok(quote && quote.referenced_url === 'https://x.com/someone_else/status/1111');
  // newest first
  const dates = h.tweetList.map((x) => x.created_at);
  assert.deepEqual(dates, [...dates].sort().reverse());
});

test('options for replies and reposts are honoured', async () => {
  const { h, mock } = make({ settings: { includeReplies: false, includeRetweets: true, startDate: '2015-01-01', endDate: '2015-06-30' } });
  await h.run();
  assert.ok(![...h.tweets.values()].some((t) => t.type === 'reply'));
  assert.ok([...h.tweets.values()].some((t) => t.type === 'retweet'));
  assert.equal(h.tweets.size, expectedIds(mock, { end: '2015-06-30', replies: false, retweets: true }).size);
});

test('the request limit is a hard ceiling and partial results are kept', async () => {
  const { h, budget, mock } = make({ max: 10 });
  await h.run();
  assert.equal(budget.used, 10);
  assert.equal(mock.state.calls.filter((c) => !c.path.startsWith('wayback')).length, 10);
  assert.equal(h.finishReason, 'budget');
  assert.ok(h.tweets.size > 0);
});

test('endless cursors cannot run past 100 requests', async () => {
  const { h, budget } = make({ mockOpts: { endlessSearch: true } });
  await h.run();
  assert.equal(budget.used, 100);
  assert.equal(h.status, STATUS.FINISHED);
  assert.equal(h.finishReason, 'budget');
  assert.equal(h.tweets.size, 99); // 1 profile request + 99 search pages, one new post each
});

test('a window with no posts closes when Sorsa returns no cursor', async () => {
  const { h, mock } = make({ settings: { startDate: '2013-06-01', endDate: '2013-06-30' }, mockOpts: { accountCreated: new Date(Date.UTC(2010, 0, 1)) } });
  // No posts exist in June 2013 in the mock; the API returns no cursor, so the window closes after one page.
  await h.run();
  assert.equal(h.finishReason, 'complete');
  assert.equal(mock.state.calls.filter((c) => c.path === '/search-tweets').length, 1);
});

test('pause stops after the current request and resume continues from the same cursor', async () => {
  let progress = 0;
  let harvester;
  const ctx = make({ onEvent: (type) => { if (type === 'progress' && ++progress === 5) harvester.pause(); } });
  harvester = ctx.h;
  await harvester.run();
  assert.equal(harvester.status, STATUS.PAUSED);
  const usedAtPause = ctx.budget.used;
  const callsAtPause = ctx.mock.state.calls.length;
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(ctx.mock.state.calls.length, callsAtPause, 'no calls while paused');
  await harvester.run();
  assert.equal(harvester.finishReason, 'complete');
  assert.equal(harvester.tweets.size, expectedIds(ctx.mock).size);
  assert.ok(ctx.budget.used > usedAtPause);

  // Same request count as an uninterrupted run
  restore();
  const straight = make();
  await straight.h.run();
  assert.equal(ctx.budget.used, straight.budget.used);
});

test('stop ends the run immediately and keeps collected posts', async () => {
  let progress = 0;
  let harvester;
  const ctx = make({ onEvent: (type) => { if (type === 'progress' && ++progress === 4) harvester.stop(); } });
  harvester = ctx.h;
  await harvester.run();
  assert.equal(harvester.status, STATUS.STOPPED);
  assert.equal(harvester.finishReason, 'stopped');
  assert.ok(harvester.tweets.size > 0);
  await harvester.run();
  assert.equal(harvester.status, STATUS.STOPPED, 'a stopped run cannot be resumed');
});

test('stop while paused ends the run', async () => {
  let harvester;
  const ctx = make({ onEvent: (type) => { if (type === 'progress') harvester.pause(); } });
  harvester = ctx.h;
  await harvester.run();
  assert.equal(harvester.status, STATUS.PAUSED);
  harvester.stop();
  assert.equal(harvester.status, STATUS.STOPPED);
});

test('an API error mid-run pauses with results preserved; resume with a fixed key finishes', async () => {
  const ctx = make({ mockOpts: { failures: [{ path: '/search-tweets', onCall: 6, status: 403, times: 1 }] } });
  await ctx.h.run();
  assert.equal(ctx.h.status, STATUS.PAUSED);
  assert.equal(ctx.h.lastError.status, 403);
  const kept = ctx.h.tweets.size;
  assert.ok(kept > 0);
  await ctx.h.run();
  assert.equal(ctx.h.finishReason, 'complete');
  assert.equal(ctx.h.tweets.size, expectedIds(ctx.mock).size);
});

test('a wrong key pauses at the profile step and can be corrected', async () => {
  const ctx = make({ key: 'wrong' });
  await ctx.h.run();
  assert.equal(ctx.h.status, STATUS.PAUSED);
  assert.equal(ctx.h.lastError.status, 401);
  ctx.client.setApiKey('test-key');
  await ctx.h.run();
  assert.equal(ctx.h.finishReason, 'complete');
});

test('an unknown account fails without retrying', async () => {
  const ctx = make({ settings: { handle: 'nobody_here' } });
  await ctx.h.run();
  assert.equal(ctx.h.status, STATUS.FAILED);
  assert.equal(ctx.budget.used, 1);
});

test('protected accounts are refused', async () => {
  const ctx = make({ mockOpts: { protectedAccount: true } });
  await ctx.h.run();
  assert.equal(ctx.h.status, STATUS.FAILED);
  assert.match(ctx.h.lastError.message, /protected/);
});

test('windows before the account existed are skipped without requests', async () => {
  const ctx = make({ settings: { startDate: '2013-01-01', endDate: '2014-12-31' } });
  await ctx.h.run();
  const skipped = ctx.h.windows.filter((w) => w.note === 'before account creation');
  assert.equal(skipped.length, 17); // Jan 2013 to May 2014
  const searched = ctx.mock.state.calls.filter((c) => c.path === '/search-tweets').map((c) => c.body.query);
  assert.ok(!searched.some((q) => q.includes('since:2013-')));
});

test('snapshots round-trip and resume where they left off', async () => {
  let progress = 0;
  let harvester;
  const ctx = make({ onEvent: (type) => { if (type === 'progress' && ++progress === 8) harvester.pause(); } });
  harvester = ctx.h;
  await harvester.run();
  const snap = JSON.parse(JSON.stringify(harvester.snapshot()));
  assert.equal(snap.budgetUsed, ctx.budget.used);

  const restored = Harvester.fromSnapshot(snap);
  assert.equal(restored.status, STATUS.PAUSED);
  assert.equal(restored.tweets.size, harvester.tweets.size);
  const budget = new RequestBudget(snap.budgetMax, snap.budgetUsed);
  restored.attach({ client: new SorsaClient({ apiKey: 'test-key', budget, fetchImpl: createProxyFetch(), sleepImpl: async () => {} }), budget });
  await restored.run();
  assert.equal(restored.finishReason, 'complete');
  assert.equal(restored.tweets.size, expectedIds(ctx.mock).size);
  assert.equal(budget.used, ctx.budget.used + (budget.used - snap.budgetUsed));
});

test('single-window search pages through the whole range', async () => {
  const ctx = make({ settings: { monthly: false } });
  await ctx.h.run();
  assert.equal(ctx.h.windows.length, 1);
  assert.equal(ctx.h.tweets.size, expectedIds(ctx.mock).size);
});

test('timeline scan stops once it passes the start date and ignores the pinned post', async () => {
  const ctx = make({ settings: { mode: 'timeline', startDate: '2016-06-01', endDate: '2016-12-31' } });
  await ctx.h.run();
  assert.equal(ctx.h.finishReason, 'complete');
  assert.equal(ctx.h.windows[0].note, 'reached the start date');
  assert.equal(ctx.h.tweets.size, expectedIds(ctx.mock, { start: '2016-06-01' }).size);
  const call = ctx.mock.state.calls.find((c) => c.path === '/user-tweets');
  assert.equal(call.body.user_id, '2244994945');
  assert.equal(call.body.type, 'posts');
  assert.equal(call.body.with_replies, true);
  // the pinned 2014 post at the top must not end the scan early
  assert.ok(ctx.mock.state.calls.filter((c) => c.path === '/user-tweets').length > 1);
});

test('a window ends after two empty pages even when the cursor keeps advancing', async () => {
  const budget = new RequestBudget(100);
  let n = 0;
  const fetchImpl = async (url, init) => {
    const { endpoint } = JSON.parse(init.body);
    if (endpoint === '/info') return new Response(JSON.stringify({ id: '1', username: 'a', created_at: 'Mon Jan 05 10:00:00 +0000 2009', protected: false }), { status: 200 });
    n += 1;
    return new Response(JSON.stringify({ tweets: [], next_cursor: `c${n}` }), { status: 200 });
  };
  const client = new SorsaClient({ apiKey: 'k', budget, fetchImpl, sleepImpl: async () => {} });
  const h = new Harvester({ client, budget, settings: { ...DEFAULTS, handle: 'a', startDate: '2015-01-01', endDate: '2015-03-31' } });
  await h.run();
  assert.equal(h.finishReason, 'complete');
  assert.equal(n, 6); // 3 windows x 2 empty pages
  assert.ok(h.windows.every((w) => w.note === 'two empty pages'));
});
