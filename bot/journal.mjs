// What the bot must remember across a restart: one state file, replaced as a whole, and an event log.
import { appendFileSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { join } from 'node:path';

const BUSY = ['EPERM', 'EACCES', 'EBUSY']; // Windows: something else has the file open for a moment
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export function createJournal(dir, { rename = renameSync } = {}) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'state.json');
  const log = join(dir, 'log.jsonl');

  function move(from, to) {
    for (let attempt = 1; ; attempt++) {
      try {
        return rename(from, to);
      } catch (err) {
        if (attempt === 20 || !BUSY.includes(err.code)) throw err;
        pause(25);
      }
    }
  }

  return {
    load() {
      let text;
      try {
        text = readFileSync(file, 'utf8');
      } catch (err) {
        if (err.code === 'ENOENT') return null;
        throw err;
      }
      try {
        return JSON.parse(text);
      } catch {
        move(file, join(dir, `state.unreadable-${Date.now()}.json`));
        return null;
      }
    },

    // On disk before the old file is replaced, so there is a whole file at any moment.
    save(state) {
      const next = join(dir, 'state.next.json');
      const fd = openSync(next, 'w');
      try {
        writeSync(fd, JSON.stringify(state));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      move(next, file);
    },

    // For people to read. A line that cannot be written must not keep an order from going out.
    event(type, data = {}) {
      try {
        appendFileSync(log, `${JSON.stringify({ at: new Date().toISOString(), type, ...data })}\n`);
      } catch {
        // the window still shows it
      }
    },
  };
}
