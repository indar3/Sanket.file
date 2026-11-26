import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { SorsaClient, RequestBudget, ApiError, BudgetExhaustedError } from '../public/js/sorsa-client.js';
import { createUpstreamMock } from './mocks/upstream-mock.mjs';
import { installUpstream, createProxyFetch } from './mocks/proxy-fetch.mjs';

let mock; let restore;
const noSleep = async () => {};
function setup(opts) { mock = createUpstreamMock(opts); restore = installUpstream(mock); }
afterEach(() => restore && restore());

function client(budget, key = 'test-key', extra = {}) {
  return new SorsaClient({ apiKey: key, budget, fetchImpl: createProxyFetch(), sleepImpl: noSleep, ...extra });
}

test('a successful call uses one request', async () => {
  setup();
  const b = new RequestBudget(100);
  const info = await client(b).info({ username: 'archive_demo' });
  assert.equal(info.username, 'archive_demo');
  assert.equal(b.used, 1);
  assert.equal(b.remaining, 99);
});

test('429 and 5xx are retried with backoff, and every attempt is counted', async () => {
  setup({ failures: [{ path: '/info', onCall: 1, status: 429, times: 1 }, { path: '/info', onCall: 2, status: 500, times: 1 }] });
  const b = new RequestBudget(100);
  const retries = [];
  const info = await client(b, 'test-key', { onRetry: (r) => retries.push(r) }).info({ username: 'archive_demo' });
  assert.equal(info.id, '2244994945');
  assert.equal(b.used, 3);
  assert.deepEqual(retries.map((r) => r.waitMs), [1000, 2000]);
});

test('401 is not retried', async () => {
  setup();
  const b = new RequestBudget(100);
  await assert.rejects(client(b, 'wrong').info({ username: 'archive_demo' }), (e) => e instanceof ApiError && e.status === 401 && !e.retryable);
  assert.equal(b.used, 1);
});

test('404 is marked fatal and not retried', async () => {
  setup();
  const b = new RequestBudget(100);
  await assert.rejects(client(b).info({ username: 'nobody_here' }), (e) => e.status === 404 && e.fatal);
  assert.equal(b.used, 1);
});

test('persistent 5xx gives up after 3 retries', async () => {
  setup({ failures: [{ path: '/info', onCall: 1, status: 503, times: 10 }] });
  const b = new RequestBudget(100);
  await assert.rejects(client(b).info({ username: 'archive_demo' }), (e) => e.status === 503 && e.retryable);
  assert.equal(b.used, 4);
});

test('the budget is never exceeded, retries included', async () => {
  setup({ failures: [{ path: '/info', onCall: 1, status: 500, times: 10 }] });
  const b = new RequestBudget(2);
  await assert.rejects(client(b).info({ username: 'archive_demo' }), (e) => e instanceof ApiError && e.status === 500);
  assert.equal(b.used, 2);
  await assert.rejects(client(b).info({ username: 'archive_demo' }), BudgetExhaustedError);
  assert.equal(b.used, 2);
});

test('network failures are retried, then reported as retryable', async () => {
  const b = new RequestBudget(10);
  let calls = 0;
  const c = new SorsaClient({ apiKey: 'k', budget: b, sleepImpl: noSleep, fetchImpl: async () => { calls += 1; throw new TypeError('fetch failed'); } });
  await assert.rejects(c.info({ username: 'a' }), (e) => e.status === 0 && e.retryable);
  assert.equal(calls, 4);
});

test('the key travels in the X-Sorsa-Api-Key header to the proxy', async () => {
  const seen = [];
  const b = new RequestBudget(5);
  const c = new SorsaClient({ apiKey: 'secret', budget: b, sleepImpl: noSleep, fetchImpl: async (url, init) => {
    seen.push({ url, init });
    return new Response('{"id":"1"}', { status: 200 });
  } });
  await c.searchTweets({ query: 'from:a' });
  assert.equal(seen[0].url, '/api/sorsa');
  assert.equal(seen[0].init.headers['X-Sorsa-Api-Key'], 'secret');
  assert.deepEqual(JSON.parse(seen[0].init.body), { endpoint: '/search-tweets', method: 'POST', query: null, body: { query: 'from:a' } });
});
