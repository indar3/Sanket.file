import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toCSV, csvCell, buildJSONExport, exportFilename } from '../public/js/exporters.js';

test('csvCell escapes quotes, commas and newlines', () => {
  assert.equal(csvCell('plain'), 'plain');
  assert.equal(csvCell('a,b'), '"a,b"');
  assert.equal(csvCell('say "hi"'), '"say ""hi"""');
  assert.equal(csvCell('line1\nline2'), '"line1\nline2"');
  assert.equal(csvCell(null), '');
  assert.equal(csvCell(0), '0');
});

test('csvCell neutralises formulas but leaves ordinary @mentions and negatives', () => {
  assert.equal(csvCell('=HYPERLINK("x")'), '"\'=HYPERLINK(""x"")"');
  assert.equal(csvCell('+1 for this'), "'+1 for this");
  assert.equal(csvCell('@SUM(A1)'), "'@SUM(A1)");
  assert.equal(csvCell('@friend thanks'), '@friend thanks');
  assert.equal(csvCell('-5 degrees today'), '-5 degrees today');
});

test('toCSV writes a BOM, header and CRLF rows', () => {
  const csv = toCSV([{ id: '1', created_at: '2015-01-01T00:00:00.000Z', username: 'a', type: 'post', text: 'hi, there', url: 'https://x.com/a/status/1' }]);
  assert.ok(csv.startsWith('\uFEFFtweet_id,created_at_utc,username,type,text,url'));
  const lines = csv.slice(1).split('\r\n');
  assert.equal(lines.length, 3);
  assert.ok(lines[1].startsWith('1,2015-01-01T00:00:00.000Z,a,post,"hi, there",https://x.com/a/status/1'));
});

test('JSON export records run completeness and provenance', () => {
  const out = buildJSONExport({
    tweets: [{ id: '1' }], profile: { id: '9', username: 'a', display_name: 'A', created_at: null },
    settings: { handle: 'a', startDate: '2015-01-01', endDate: '2016-12-31', mode: 'search', monthly: true, includeReplies: true, includeRetweets: false },
    history: null, requestsUsed: 40, requestLimit: 100, finishReason: 'budget', status: 'finished',
  });
  assert.equal(out.run.complete, false);
  assert.equal(out.run.post_count, 1);
  assert.equal(out.account.user_id, '9');
  assert.equal(out.query.start_date, '2015-01-01');
  assert.equal(exportFilename('@a b', '2015-01-01', '2016-12-31', 'csv'), 'x-ab-2015-01-01_to_2016-12-31.csv');
});
