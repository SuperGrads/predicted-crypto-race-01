import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { onlyCopy } from '../bot/lock.mjs';

const RUN = fileURLToPath(new URL('../bot/run.mjs', import.meta.url));
const PORT = 47_829; // not one the bot uses

// Starts the real program with nothing of this machine's environment that could matter.
function launch(args, env = {}) {
  const { status, stderr, stdout } = spawnSync(process.execPath, [RUN, ...args], { env: { SystemRoot: process.env.SystemRoot, ...env }, encoding: 'utf8', timeout: 20_000 });
  return { status, output: stdout + stderr };
}

test('a second copy is refused while the first one lives', async () => {
  const release = await onlyCopy(PORT);
  await assert.rejects(onlyCopy(PORT), /already running/);
  await release();
  await (await onlyCopy(PORT))();
});

test('a wrong launch ends with one clear line and a code that says do not restart', () => {
  const cases = [
    [[], {}, /--profile must be one of: cautious, leader/],
    [['--profile', 'leader', '--live'], {}, /CT_API_KEY/],
    [['--profile', 'leader', '--live'], { CT_API_KEY: 'k', PREDICTED_AGENT_HANDLE: 'a', RACE_COMMIT8: 'XYZ' }, /RACE_COMMIT8/],
  ];
  for (const [args, env, message] of cases) {
    const { status, output } = launch(args, env);
    assert.equal(status, 2, output);
    assert.match(output, message);
    assert.ok(!output.includes(' at '), 'no stack trace');
  }
});
