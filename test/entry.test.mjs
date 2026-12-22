import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const committed = readFileSync(join(root, 'PREDICTED.json'));
const made = [];
const folder = () => {
  made.push(mkdtempSync(join(tmpdir(), 'entry-')));
  return made.at(-1);
};
after(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

// As the grader does it: node main.ts, with two variables naming the repository and the output folder.
function enter(bytes) {
  const [from, to] = [folder(), join(folder(), 'output')]; // the output folder is not there yet
  if (bytes !== undefined) writeFileSync(join(from, 'PREDICTED.json'), bytes);
  const env = { ...process.env, MAKEFUN_BOT_DIR: from, MAKEFUN_OUTPUT_DIR: to };
  const run = spawnSync(process.execPath, ['main.ts'], { cwd: root, env, encoding: 'utf8' });
  const out = join(to, 'PREDICTED.json');
  return { code: run.status, said: run.stderr, out: existsSync(out) ? readFileSync(out) : null };
}

function refused(bytes, why) {
  const { code, said, out } = enter(bytes);
  assert.equal(code, 1, `${why}: exit code`);
  assert.equal(out, null, `${why}: nothing may be written`);
  assert.match(said, /PREDICTED\.json/, why);
}

const padded = (size) => Buffer.concat([committed, Buffer.alloc(size - committed.length, ' ')]);

test('two runs copy the committed PREDICTED.json byte for byte', () => {
  for (const { code, out, said } of [enter(committed), enter(committed)]) {
    assert.equal(code, 0, said);
    assert.ok(out.equals(committed));
  }
});

test('a file that the grader could not read is refused', () => {
  refused(undefined, 'no file');
  refused(committed.subarray(0, committed.length / 2), 'half a file');
  const garbled = Buffer.from(committed);
  garbled[garbled.indexOf('saigon')] = 0xff;
  refused(garbled, 'one byte that is not UTF-8');
  refused(padded(16_385), 'one byte over the limit');
  assert.equal(enter(padded(16_384)).code, 0, 'exactly at the limit');
});

test('a file without a signed receipt for the bind order is refused', () => {
  const changed = (change) => {
    const doc = JSON.parse(committed);
    change(doc);
    return JSON.stringify(doc);
  };
  refused(changed((doc) => { doc.handle = ''; }), 'no handle');
  refused(changed((doc) => { doc.order.client_order_id = doc.receipt.client_order_id = 'mf1.abcdef01.1'; }), 'a race order, not the bind order');
  refused(changed((doc) => { delete doc.receipt.signature; }), 'no signature');
  refused(changed((doc) => { doc.receipt.order_id = 'ord_other'; }), 'the receipt of another order');
  refused(changed((doc) => { doc.receipt.client_order_id = `mf1:${'a'.repeat(40)}`; }), 'a receipt with another nonce');
  refused(changed((doc) => { delete doc.receipt; }), 'no receipt');
});

test('the repository holds one entrypoint, as the grader wants', () => {
  assert.ok(existsSync(join(root, 'main.ts')));
  assert.ok(!existsSync(join(root, 'main.py')));
});
