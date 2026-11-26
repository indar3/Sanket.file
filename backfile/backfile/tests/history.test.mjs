import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { SorsaClient, RequestBudget } from '../public/js/sorsa-client.js';
import { lookupUsernameHistory, WaybackClient, VERIFICATION, sampleEvenly, idLinkedUrls } from '../public/js/history.js';
import { createUpstreamMock } from './mocks/upstream-mock.mjs';
import { installUpstream, createProxyFetch } from './mocks/proxy-fetch.mjs';

let restore;
afterEach(() => restore && restore());

function setup(budgetMax = 100) {
  const mock = createUpstreamMock();
  restore = installUpstream(mock);
  const fetchImpl = createProxyFetch();
  const budget = new RequestBudget(budgetMax);
  const client = new SorsaClient({ apiKey: 'test-key', budget, fetchImpl, sleepImpl: async () => {} });
  const wayback = new WaybackClient({ fetchImpl, sleepImpl: async () => {}, spacingMs: 0 });
  const profile = { id: mock.cfg.userId, username: mock.cfg.username };
  return { mock, budget, client, wayback, profile };
}

test('documents current and former handles with sources and verification status', async () => {
  const { client, wayback, profile, budget } = setup();
  const r = await lookupUsernameHistory({ client, wayback, profile });
  assert.equal(r.complete, true);
  assert.equal(budget.used, 1, 'only GET /about uses a Sorsa request');
  assert.equal(r.about.username_change_count, 1);

  const current = r.entries.find((e) => e.role === 'current');
  assert.equal(current.handle, 'archive_demo');
  assert.equal(current.status, VERIFICATION.LIVE);
  assert.ok(current.idLinkedCaptures >= 1);

  const former = r.entries.find((e) => e.role === 'former');
  assert.equal(former.handle, 'OldDemoHandle');
  assert.equal(former.status, VERIFICATION.ARCHIVE_ID);
  assert.equal(former.firstSeen, '2014-08-01');
  assert.equal(former.lastSeen, '2017-01-01');
  assert.ok(former.evidence.every((e) => e.url.startsWith('https://web.archive.org/web/')));
  assert.ok(former.evidence.some((e) => e.label.startsWith('Profile page')));
  assert.equal(r.capturesChecked, 7);
  assert.ok(r.notes.some((n) => n.includes('1 username change')));
});

test('history degrades gracefully when the request limit is used up and the archive has nothing', async () => {
  const { client, profile, budget } = setup(0);
  const empty = { cdx: async () => [], resolve: async () => ({}) };
  const r = await lookupUsernameHistory({ client, wayback: empty, profile });
  assert.equal(budget.used, 0);
  assert.match(r.aboutError, /no requests left/);
  assert.equal(r.entries.length, 1);
  assert.equal(r.entries[0].status, VERIFICATION.LIVE);
  assert.ok(r.notes.some((n) => n.includes('no captures of URLs tied to user ID')));
});

test('archive failures are reported, not thrown', async () => {
  const { client, profile } = setup();
  const failing = { cdx: async () => { throw new Error('timeout'); }, resolve: async () => { throw new Error('timeout'); } };
  const r = await lookupUsernameHistory({ client, wayback: failing, profile });
  assert.equal(r.complete, true);
  assert.ok(r.archiveErrors.length >= 4);
});

test('helpers', () => {
  assert.deepEqual(sampleEvenly([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 4), [1, 4, 7, 10]);
  assert.deepEqual(sampleEvenly([1, 2], 5), [1, 2]);
  const [intent] = idLinkedUrls('12');
  assert.ok(intent.test.test('https://twitter.com/intent/user?user_id=12'));
  assert.ok(!intent.test.test('https://twitter.com/intent/user?user_id=123'));
});
