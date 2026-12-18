// The reading calendar: which books were read on which day, and what happened.

import test from 'node:test';
import assert from 'node:assert/strict';
import { loadFunctions } from './extract.mjs';

const C = loadFunctions(['readingByDay', 'dayBookFacts']);

const books = [
  { id: 'a', title: 'Alpha', author: 'A', status: 'read', startDate: '2026-11-02', date: '2026-11-09' },
  { id: 'b', title: 'Beta', author: 'B', status: 'reading', startDate: '2026-11-05' },
  { id: 'c', title: 'Gamma', author: 'C', status: 'read', date: '2026-11-09' },
  { id: 'w', title: 'Wish', author: 'W', status: 'wishlist', startDate: '2026-11-05' },
  { id: 'y', title: 'Yearly', author: 'Y', status: 'read', yearOnly: 2019, date: '2019-01-01' },
];
const prog = {
  a: [{ date: '2026-11-02', type: 'pages', cur: 40, total: 300 }, { date: '2026-11-05', type: 'pages', cur: 70, total: 300 }, { date: '2026-11-05', type: 'pages', cur: 90, total: 300 },
    { date: '2026-11-09', type: 'nocount', cur: 0, total: 0, note: 'Saved a highlight' }, { date: '2026-11-09', type: 'nocount', cur: 0, total: 0, note: 'Saved a highlight' }, { date: '2026-11-09', type: 'nocount', cur: 0, total: 0, note: 'Saved a word' }],
  b: [{ date: '2026-11-06', type: 'audio', cur: 35, total: 100 }, { date: '2026-11-07', type: 'nocount', cur: 0, total: 0, note: 'Reading session' }],
};

test('a book is on every day anything was logged, plus the day it was started and finished', () => {
  const d = C.readingByDay(books, prog);
  assert.deepEqual(Object.keys(d).sort(), ['2026-11-02', '2026-11-05', '2026-11-06', '2026-11-07', '2026-11-09']);
  assert.deepEqual(d['2026-11-06'], ['b']);
  assert.deepEqual(d['2026-11-07'], ['b']);
});

test('on a busy day the finished book comes first, then ones started, then the rest by title', () => {
  const d = C.readingByDay(books, prog);
  assert.deepEqual(d['2026-11-09'], ['a', 'c'], 'finished: Alpha before Gamma');
  assert.deepEqual(d['2026-11-05'], ['b', 'a'], 'Beta started today, Alpha only logged');
  assert.deepEqual(d['2026-11-02'], ['a']);
});

test('the wishlist and books with only a year are left out', () => {
  const d = C.readingByDay(books, prog);
  assert.ok(!Object.values(d).flat().includes('w'));
  assert.ok(!Object.values(d).flat().includes('y'));
  assert.ok(!d['2019-01-01']);
});

test('an unfinished book is not marked finished, and a book with no dates is nowhere', () => {
  assert.deepEqual(C.readingByDay([{ id: 'n', title: 'N', status: 'reading', date: '2026-01-01' }], {}), {}, 'a stray date on an unfinished book');
  assert.deepEqual(C.readingByDay([], {}), {});
  assert.deepEqual(C.readingByDay([{ id: 'x', title: 'X', status: 'unread' }], { x: [] }), {});
});

test('the day’s facts: pages with the gain, finishing, highlights and words', () => {
  assert.deepEqual(C.dayBookFacts(books[0], '2026-11-02', prog), ['Started it', 'Read to page 40']);
  assert.deepEqual(C.dayBookFacts(books[0], '2026-11-05', prog), ['Read to page 90 · +50 pages'], 'two logs in a day: the last page, and the gain since the day before');
  assert.deepEqual(C.dayBookFacts(books[0], '2026-11-09', prog), ['✓ Finished it', '✦ 2 highlights', 'Aa 1 word']);
});

test('audio, a plain "read today" and a book only started that day', () => {
  assert.deepEqual(C.dayBookFacts(books[1], '2026-11-06', prog), ['🎧 Listened to 35%']);
  assert.deepEqual(C.dayBookFacts(books[1], '2026-11-07', prog), ['Read']);
  assert.deepEqual(C.dayBookFacts(books[1], '2026-11-05', prog), ['Started it']);
  assert.deepEqual(C.dayBookFacts(books[2], '2026-11-09', prog), ['✓ Finished it']);
});
