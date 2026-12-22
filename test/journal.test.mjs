import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createJournal } from '../bot/journal.mjs';

function folder(t) {
  const dir = mkdtempSync(join(tmpdir(), 'race-journal-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('what was saved is there after a restart, in a folder that did not exist', (t) => {
  const dir = join(folder(t), 'state', 'live');
  assert.equal(createJournal(dir).load(), null);
  createJournal(dir).save({ n: 7, pending: { 'mf1.fd52ded3.7': { qty: '1.5' } } });
  assert.deepEqual(createJournal(dir).load(), { n: 7, pending: { 'mf1.fd52ded3.7': { qty: '1.5' } } });
});

test('a crash in the middle of writing leaves the last good state', (t) => {
  const dir = folder(t);
  createJournal(dir).save({ n: 7 });
  const rename = () => {
    throw new Error('power cut');
  };
  assert.throws(() => createJournal(dir, { rename }).save({ n: 8 }), /power cut/);
  assert.deepEqual(createJournal(dir).load(), { n: 7 });
});

test('a virus scanner holding the file for a moment does not lose a save', (t) => {
  const dir = folder(t);
  let tries = 0;
  const rename = (from, to) => {
    tries += 1;
    if (tries < 3) throw Object.assign(new Error('busy'), { code: 'EPERM' });
    renameSync(from, to);
  };
  createJournal(dir, { rename }).save({ n: 9 });
  assert.deepEqual(createJournal(dir).load(), { n: 9 });
});

test('an unreadable state file is set aside, not deleted, and the bot starts from the venue', (t) => {
  const dir = folder(t);
  writeFileSync(join(dir, 'state.json'), '{"n": 7, "pend');
  assert.equal(createJournal(dir).load(), null);
  const aside = readdirSync(dir).find((name) => name.startsWith('state.unreadable'));
  assert.equal(readFileSync(join(dir, aside), 'utf8'), '{"n": 7, "pend');
});

test('events are appended, one JSON object per line, across restarts', (t) => {
  const dir = folder(t);
  createJournal(dir).event('order', { n: 1 });
  createJournal(dir).event('fill', { n: 2 });
  const lines = readFileSync(join(dir, 'log.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(lines.map(({ type, n }) => [type, n]), [['order', 1], ['fill', 2]]);
  assert.ok(Math.abs(Date.parse(lines[0].at) - Date.now()) < 60_000);
});

test('a log that cannot be written stops nothing', (t) => {
  const dir = folder(t);
  mkdirSync(join(dir, 'log.jsonl')); // as good as a file that another program has locked
  const journal = createJournal(dir);
  journal.event('order', { n: 1 });
  journal.save({ n: 1 });
  assert.deepEqual(journal.load(), { n: 1 });
});
