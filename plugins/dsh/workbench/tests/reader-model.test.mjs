import {test} from 'node:test';
import assert from 'node:assert/strict';
import {lineIndex, matchTarget, overviewMarks, MAX_VIEW} from '../src/reader/reader-model.mjs';

test('folds map hidden lines to their parent across virtual sections', () => {
  const {count, lineAt, indexAt} = lineIndex(MAX_VIEW + 12, {2: 9, 3: 7}, null);
  assert.equal(count, MAX_VIEW + 5);
  assert.equal(indexAt(8), 1);
  assert.equal(lineAt(2), 10);
  assert.equal(lineAt(indexAt(MAX_VIEW + 11)), MAX_VIEW + 11);
});

test('search wraps between rows and occurrences within the same row', async () => {
  const hits = {total: 2, marks: [{line: 9, index: 0, count: 2}, {line: 15, index: 2, count: 1}]};
  const view = lineIndex(20, {2: 14}, hits);
  assert.equal(view.indexAt(9), 0);
  assert.equal(view.lineAt(1), 15);
  const last = await matchTarget(hits, null, -1);
  assert.equal(last.line, 15);
  const first = await matchTarget(hits, last, 1);
  assert.equal(first.line, 9);
  assert.equal((await matchTarget(hits, first, 1)).within, 1);
  assert.equal(await matchTarget(null, last, 1), null);
});

test('only uncached occurrences request another page of evidence', async () => {
  const hits = {marksLimited: true, occurrences: 3, marks: [{line: 5, index: 0, count: 2}]};
  const first = await matchTarget(hits, null, 1);
  const second = await matchTarget(hits, first, 1);
  const target = await matchTarget(hits, second, 1, async index => ({index, line: 5000}));
  assert.deepEqual(target, {index: 2, line: 5000});
  const meta = {total: 5000, diagnostics: [{line: 5, severity: 'error'}, {line: 6, severity: 'error'}]};
  assert.deepEqual(overviewMarks(meta, hits).map(mark => mark.severity), ['error', 'match']);
});
