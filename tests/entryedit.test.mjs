// Editing a journal entry. Sync identifies an entry by its text, so an edit
// that changes the text has to be a delete plus a new entry (with a tombstone),
// and one that changes only the page or note has to win by being newer.

import test from 'node:test';
import assert from 'node:assert/strict';
import { loadFunctions } from './extract.mjs';

const E = loadFunctions(['entryKey', 'entryId', 'isHighlight', 'editedEntry', 'applyEntryEdit', 'normEntries', 'mergeEntryMap', 'dropDeletedEntries']);

const hl = (over = {}) => ({ date: '2026-06-10', time: '9:00 PM', type: 'highlight', text: 'Lucy danced to another record.', page: '112', note: 'tender', at: 1, ...over });
const note = (over = {}) => ({ date: '2026-06-11', time: '8:00 PM', text: 'Slow start, then it opens up.', at: 1, ...over });

test('editing the text of a highlight changes it, bumps its stamp and says the key moved', () => {
  const r = E.editedEntry(hl(), { text: '  Lucy danced to another tune.  ', page: '112', note: 'tender' }, 500);
  assert.equal(r.entry.text, 'Lucy danced to another tune.', 'trimmed');
  assert.equal(r.entry.at, 500);
  assert.equal(r.changed, true);
  assert.equal(r.keyChanged, true);
  assert.equal(r.entry.date, '2026-06-10', 'everything else is kept');
});

test('changing only the page or note keeps the key; clearing them removes them', () => {
  const r = E.editedEntry(hl(), { text: 'Lucy danced to another record.', page: '113', note: '' }, 500);
  assert.equal(r.keyChanged, false);
  assert.equal(r.entry.page, '113');
  assert.equal('note' in r.entry, false);
  assert.equal(E.editedEntry(hl(), { text: 'Lucy danced to another record.', page: '112', note: 'tender' }, 500).changed, false, 'nothing changed');
  assert.equal(E.editedEntry(hl({ text: 'Same.  ' }), { text: 'Same.', page: '112', note: 'tender' }, 500).changed, false, 'stray spaces are not a change');
});

test('a plain note only has text, and page or note fields are ignored on it', () => {
  const r = E.editedEntry(note(), { text: 'Slow start.', page: '9', note: 'x' }, 500);
  assert.equal(r.entry.text, 'Slow start.');
  assert.equal('page' in r.entry, false);
  assert.equal('note' in r.entry, false);
});

test('applyEntryEdit edits in place and reports what happened', () => {
  const db = { b1: [hl(), note()] };
  const k = E.entryKey(db.b1[0]);
  assert.equal(E.applyEntryEdit(db, 'b1', k, { text: 'Lucy danced.', page: '112', note: 'tender' }, 9).status, 'edited');
  assert.equal(db.b1[0].text, 'Lucy danced.');
  assert.equal(db.b1.length, 2);
  assert.equal(E.applyEntryEdit(db, 'b1', k, { text: 'x' }, 9).status, 'gone', 'the old wording is no longer there');
  assert.equal(E.applyEntryEdit(db, 'b1', E.entryKey(db.b1[1]), { text: '   ' }, 9).status, 'empty');
  assert.equal(E.applyEntryEdit(db, 'b1', E.entryKey(db.b1[1]), { text: db.b1[1].text }, 9).status, 'same');
  assert.equal(E.applyEntryEdit({}, 'nope', k, { text: 'x' }, 9).status, 'gone');
});

test('an edit that makes two entries identical merges them instead of leaving a twin', () => {
  const a = note({ text: 'One.' }), b = note({ text: 'Two.' });
  const db = { b1: [a, b] };
  const r = E.applyEntryEdit(db, 'b1', E.entryKey(b), { text: 'One.' }, 9);
  assert.equal(r.status, 'merged');
  assert.equal(db.b1.length, 1);
  assert.equal(r.old.text, 'Two.');
});

// What sync does with it: the other device still holds the old wording.
const sync = (local, remote, del) => E.dropDeletedEntries(E.mergeEntryMap(local, remote), del, 'j');

test('a text edit sticks through sync: the old wording does not come back, the new one arrives', () => {
  const old = hl();
  const db = { b1: [old] };
  const r = E.applyEntryEdit(db, 'b1', E.entryKey(old), { text: 'Lucy danced to another tune.', page: '112', note: 'tender' }, 1000);
  const del = { [E.entryId('j', 'b1', r.old)]: 1001 }; // what tombstoneEntries writes
  const remote = { b1: [hl()] };                       // the other device, untouched, at=1
  const merged = sync(db, remote, del);
  assert.deepEqual(merged.b1.map(e => e.text), ['Lucy danced to another tune.']);
  // and the other way round: the other device pulls this device's copy
  assert.deepEqual(sync(remote, db, del).b1.map(e => e.text), ['Lucy danced to another tune.']);
});

test('a page-only edit wins over the other device’s older copy', () => {
  const old = hl();
  const db = { b1: [old] };
  E.applyEntryEdit(db, 'b1', E.entryKey(old), { text: old.text, page: '113', note: 'tender' }, 1000);
  const merged = sync(db, { b1: [hl()] }, {});
  assert.equal(merged.b1.length, 1);
  assert.equal(merged.b1[0].page, '113');
  assert.equal(sync({ b1: [hl()] }, db, {}).b1[0].page, '113', 'whichever side pulls');
});

test('putting the original wording back after an edit beats the old tombstone', () => {
  const orig = hl();
  const db = { b1: [orig] };
  const r1 = E.applyEntryEdit(db, 'b1', E.entryKey(orig), { text: 'Changed.', page: '112', note: 'tender' }, 1000);
  const del = { [E.entryId('j', 'b1', r1.old)]: 1001 };
  E.applyEntryEdit(db, 'b1', E.entryKey(db.b1[0]), { text: orig.text, page: '112', note: 'tender' }, 2000);
  assert.deepEqual(sync(db, { b1: [hl()] }, del).b1.map(e => e.text), [orig.text]);
});

test('moving an entry to another day changes its key and drops the old clock time', () => {
  const r = E.editedEntry(note(), { text: note().text, date: '2026-06-10' }, 500);
  assert.equal(r.entry.date, '2026-06-10');
  assert.equal('time' in r.entry, false);
  assert.ok(r.changed && r.keyChanged);
  const same = E.editedEntry(note(), { text: note().text, date: '2026-06-11' }, 500);
  assert.equal(same.changed, false);
  assert.equal(same.entry.time, '8:00 PM');
});
