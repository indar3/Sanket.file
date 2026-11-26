import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { handler as sorsa } from '../netlify/functions/sorsa.mjs';
import { handler as wayback, handleFromUrl, handleFromHtml, parseWaybackUrl } from '../netlify/functions/wayback.mjs';
import { createUpstreamMock } from './mocks/upstream-mock.mjs';
import { installUpstream } from './mocks/proxy-fetch.mjs';

let mock; let restore;
beforeEach(() => { mock = createUpstreamMock(); restore = installUpstream(mock); });
afterEach(() => restore());

const ev = (body, headers = { 'x-sorsa-api-key': 'test-key' }, method = 'POST') =>
  ({ httpMethod: method, headers, body: JSON.stringify(body), isBase64Encoded: false });

test('sorsa proxy forwards GET with query params and the documented ApiKey header', async () => {
  const res = await sorsa(ev({ endpoint: '/info', method: 'GET', query: { username: 'archive_demo' } }));
  assert.equal(res.statusCode, 200);
  assert.equal(JSON.parse(res.body).id, '2244994945');
  const call = mock.state.calls.at(-1);
  assert.equal(call.path, '/info');
  assert.equal(call.method, 'GET');
  assert.equal(call.query.username, 'archive_demo');
  assert.equal(call.key, 'test-key');
  assert.equal(res.headers['Cache-Control'], 'no-store');
});

test('sorsa proxy forwards POST with a JSON body', async () => {
  const body = { query: 'from:archive_demo since:2015-01-01 until:2015-02-01', order: 'latest' };
  const res = await sorsa(ev({ endpoint: '/search-tweets', method: 'POST', body }));
  assert.equal(res.statusCode, 200);
  assert.deepEqual(mock.state.calls.at(-1).body, body);
  assert.ok(Array.isArray(JSON.parse(res.body).tweets));
});

test('sorsa proxy passes upstream errors through unchanged', async () => {
  const res = await sorsa(ev({ endpoint: '/info', method: 'GET', query: { username: 'archive_demo' } }, { 'x-sorsa-api-key': 'wrong' }));
  assert.equal(res.statusCode, 401);
  assert.equal(JSON.parse(res.body).message, 'invalid api key');
});

test('sorsa proxy rejects missing keys, other endpoints, wrong methods and bad JSON', async () => {
  assert.equal((await sorsa(ev({ endpoint: '/info' }, {}))).statusCode, 401);
  assert.equal((await sorsa(ev({ endpoint: '/followers', method: 'GET' }))).statusCode, 400);
  assert.equal((await sorsa(ev({ endpoint: '/search-tweets', method: 'GET' }))).statusCode, 400);
  assert.equal((await sorsa({ httpMethod: 'GET', headers: {}, body: '' })).statusCode, 405);
  assert.equal((await sorsa({ httpMethod: 'POST', headers: { 'x-sorsa-api-key': 'k' }, body: '{nope' })).statusCode, 400);
  assert.equal(mock.state.calls.length, 0, 'nothing reached the upstream');
});

test('sorsa proxy maps network failures to 502', async () => {
  globalThis.fetch = async () => { throw new TypeError('fetch failed'); };
  const res = await sorsa(ev({ endpoint: '/info', method: 'GET', query: { username: 'x' } }));
  assert.equal(res.statusCode, 502);
});

test('wayback cdx returns rows as objects and validates the URL', async () => {
  const res = await wayback(ev({ action: 'cdx', params: { url: 'twitter.com/intent/user?user_id=2244994945', matchType: 'prefix', fl: 'timestamp,original,statuscode,mimetype', filter: 'statuscode:[23]..', collapse: 'timestamp:6', limit: '500' } }, {}));
  assert.equal(res.statusCode, 200);
  const { rows } = JSON.parse(res.body);
  assert.equal(rows.length, 7);
  assert.equal(rows[0].timestamp, '20140801000000');
  const bad = await wayback(ev({ action: 'cdx', params: { url: 'example.com' } }, {}));
  assert.equal(bad.statusCode, 400);
  const badParam = await wayback(ev({ action: 'cdx', params: { url: 'twitter.com/a', limit: '999999' } }, {}));
  assert.equal(badParam.statusCode, 400);
});

test('wayback resolve reads archived redirects, follows nearest-capture hops and parses pages', async () => {
  const url = 'https://twitter.com/intent/user?user_id=2244994945';
  const r1 = JSON.parse((await wayback(ev({ action: 'resolve', timestamp: '20150115000000', url }, {}))).body);
  assert.equal(r1.handle, 'OldDemoHandle');
  assert.equal(r1.kind, 'redirect');
  const r2 = JSON.parse((await wayback(ev({ action: 'resolve', timestamp: '20160620000000', url }, {}))).body);
  assert.equal(r2.handle, 'OldDemoHandle');
  const r3 = JSON.parse((await wayback(ev({ action: 'resolve', timestamp: '20151201000000', url }, {}))).body);
  assert.equal(r3.kind, 'page');
  assert.equal(r3.handle, 'OldDemoHandle');
  const r4 = JSON.parse((await wayback(ev({ action: 'resolve', timestamp: '20190301000000', url }, {}))).body);
  assert.equal(r4.handle, 'archive_demo');
  const bad = await wayback(ev({ action: 'resolve', timestamp: '2019', url }, {}));
  assert.equal(bad.statusCode, 400);
  const notTwitter = await wayback(ev({ action: 'resolve', timestamp: '20190301000000', url: 'https://example.com/' }, {}));
  assert.equal(notTwitter.statusCode, 400);
});

test('handle extraction helpers', () => {
  assert.equal(handleFromUrl('https://twitter.com/jack'), 'jack');
  assert.equal(handleFromUrl('http://twitter.com/#!/jack?x=1'), 'jack');
  assert.equal(handleFromUrl('https://twitter.com/intent/user?user_id=1'), null);
  assert.equal(handleFromUrl('https://twitter.com/account/suspended'), null);
  assert.deepEqual(handleFromHtml('<meta property="og:url" content="https://twitter.com/abc_1">'), { handle: 'abc_1', method: 'og:url' });
  assert.equal(handleFromHtml('<p>nothing</p>'), null);
  assert.deepEqual(parseWaybackUrl('https://web.archive.org/web/20150101000000id_/https://twitter.com/x1'),
    { timestamp: '20150101000000', target: 'https://twitter.com/x1' });
});
