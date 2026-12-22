import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { keepRunning, launch } from '../bot/keep.mjs';

const [KEEP, RUN] = ['keep', 'run'].map((name) => fileURLToPath(new URL(`../bot/${name}.mjs`, import.meta.url)));

// Answers each start with the next exit code. null is what a killed process gives.
async function run(codes) {
  const left = [...codes];
  const said = [];
  const end = await keepRunning(async () => left.shift(), { pause: 1, say: (text) => said.push(text) });
  return { end, starts: codes.length - left.length, said };
}

test('a bot that dies is started again, until it ends in good order', async () => {
  const { end, starts, said } = await run([1, null, 3, 0, 1]);
  assert.equal(end, 0);
  assert.equal(starts, 4);
  assert.equal(said.length, 3, 'one line for each restart');
});

test('a wrong launch or a second copy is not repeated', async () => {
  assert.deepEqual(await run([2, 0]), { end: 2, starts: 1, said: [] });
});

test('the real program is started with the given arguments and its exit code comes back', () => {
  const { status, stdout, stderr } = spawnSync(process.execPath, [KEEP, '--nonsense'], { env: { SystemRoot: process.env.SystemRoot }, encoding: 'utf8', timeout: 20_000 });
  assert.equal(status, 2, stderr);
  assert.match(stdout + stderr, /unknown option --nonsense/);
});

test('what the bot prints passes through this process, it does not write to the window itself', async () => {
  const seen = [];
  assert.equal(await launch(RUN, ['--nonsense'], (text) => seen.push(text)), 2);
  assert.match(seen.join(''), /unknown option --nonsense/);
});
