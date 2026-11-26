import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeHandle, parseXDate, buildWindows, buildSearchQuery, monthsInRange, rangeBounds, parseISODateUTC,
} from '../public/js/utils.js';

test('normalizeHandle accepts handles with or without @ and profile URLs', () => {
  assert.equal(normalizeHandle('nasa'), 'nasa');
  assert.equal(normalizeHandle('@nasa'), 'nasa');
  assert.equal(normalizeHandle('  @@NASA_1 '), 'NASA_1');
  assert.equal(normalizeHandle('https://x.com/nasa'), 'nasa');
  assert.equal(normalizeHandle('https://twitter.com/nasa/'), 'nasa');
  assert.equal(normalizeHandle('twitter.com/#!/nasa'), 'nasa');
  assert.equal(normalizeHandle('https://mobile.twitter.com/nasa?lang=en'), 'nasa');
});

test('normalizeHandle rejects invalid input', () => {
  for (const bad of ['', '@', 'a-b', 'toolonghandle_1234', 'has space', 'https://x.com/home', null, 42]) {
    assert.equal(normalizeHandle(bad), null, String(bad));
  }
});

test('parseXDate reads the documented X format and ISO 8601', () => {
  assert.equal(parseXDate('Mon Jan 15 10:30:00 +0000 2024').toISOString(), '2024-01-15T10:30:00.000Z');
  assert.equal(parseXDate('Tue Jun 02 20:12:29 +0000 2009').toISOString(), '2009-06-02T20:12:29.000Z');
  assert.equal(parseXDate('Tue Jun 02 20:12:29 +0200 2009').toISOString(), '2009-06-02T18:12:29.000Z');
  assert.equal(parseXDate('2021-01-01T00:00:00Z').toISOString(), '2021-01-01T00:00:00.000Z');
  assert.equal(parseXDate('garbage'), null);
  assert.equal(parseXDate(null), null);
});

test('default range builds 24 monthly windows with exclusive until dates', () => {
  const w = buildWindows('2015-01-01', '2016-12-31', true);
  assert.equal(w.length, 24);
  assert.deepEqual([w[0].since, w[0].until, w[0].untilExclusive], ['2015-01-01', '2015-01-31', '2015-02-01']);
  assert.equal(w[13].until, '2016-02-29'); // leap year
  assert.equal(w[23].untilExclusive, '2017-01-01');
  assert.equal(w[0].label, 'January 2015');
});

test('partial months are clipped to the range', () => {
  const w = buildWindows('2015-01-15', '2015-03-10', true);
  assert.equal(w.length, 3);
  assert.equal(w[0].since, '2015-01-15');
  assert.equal(w[2].until, '2015-03-10');
  assert.equal(w[2].untilExclusive, '2015-03-11');
});

test('single window covers the whole range', () => {
  const w = buildWindows('2015-01-01', '2016-12-31', false);
  assert.equal(w.length, 1);
  assert.equal(w[0].untilExclusive, '2017-01-01');
});

test('buildSearchQuery uses X advanced search operators', () => {
  const [w] = buildWindows('2015-01-01', '2015-01-31', true);
  assert.equal(buildSearchQuery('nasa', w), 'from:nasa since:2015-01-01 until:2015-02-01');
  assert.equal(buildSearchQuery('nasa', w, { includeReplies: false, includeRetweets: true }),
    'from:nasa since:2015-01-01 until:2015-02-01 -filter:replies include:nativeretweets');
});

test('range bounds are inclusive in UTC', () => {
  const { start, end } = rangeBounds('2015-01-01', '2016-12-31');
  assert.equal(start.toISOString(), '2015-01-01T00:00:00.000Z');
  assert.equal(end.toISOString(), '2016-12-31T23:59:59.999Z');
  assert.equal(monthsInRange('2015-11-01', '2016-02-01').length, 4);
  assert.equal(parseISODateUTC('2015-02-30'), null);
});
