import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PROFILES, UNIVERSE, checkProfile, readLaunch } from '../bot/config.mjs';

const KEY = 'test-key-value-that-must-not-leak';
const ENV = { CT_API_KEY: KEY, RACE_COMMIT8: 'fd52ded3', PREDICTED_AGENT_HANDLE: 'some-agent' };

test('the universe holds the coins that predicted.gg lists, and BNB is not one of them', () => {
  assert.deepEqual([...UNIVERSE], ['BTC-USD', 'ETH-USD', 'SOL-USD', 'XRP-USD']);
});

test('a launch without --live is a dry run', () => {
  assert.equal(readLaunch(['--profile', 'leader'], ENV).live, false);
  assert.equal(readLaunch(['--profile', 'leader', '--live'], ENV).live, true);
});

test('the profile must be named, there is no default', () => {
  assert.throws(() => readLaunch([], ENV), /--profile/);
  assert.throws(() => readLaunch(['--profile', 'brave'], ENV), /cautious.*leader/);
});

test('an unknown flag stops the launch instead of being ignored', () => {
  assert.throws(() => readLaunch(['--profile', 'leader', '--lvie'], ENV), /--lvie/);
});

test('a live launch needs the key, the commit and the handle', () => {
  for (const name of Object.keys(ENV)) {
    const env = { ...ENV };
    delete env[name];
    assert.throws(() => readLaunch(['--profile', 'cautious', '--live'], env), new RegExp(name));
  }
});

test('a dry run works with nothing set, so it can be tried without the key', () => {
  const launch = readLaunch(['--profile', 'cautious'], {});
  assert.equal(launch.apiKey, null);
  assert.match(launch.commit8, /^[0-9a-f]{8}$/);
});

test('a dry run can be given an end, a live run cannot', () => {
  assert.equal(readLaunch(['--profile', 'leader', '--minutes', '3'], {}).minutes, 3);
  assert.equal(readLaunch(['--profile', 'leader'], {}).minutes, Infinity);
  assert.throws(() => readLaunch(['--profile', 'leader', '--minutes', 'soon'], {}), /--minutes/);
  assert.throws(() => readLaunch(['--profile', 'leader', '--minutes'], {}), /--minutes/);
  assert.throws(() => readLaunch(['--profile', 'leader', '--live', '--minutes', '3'], ENV), /--minutes/);
});

test('a malformed commit is refused, and no error message shows the key', () => {
  for (const bad of ['FD52DED3', 'fd52ded', 'fd52ded30', 'zzzzzzzz']) {
    assert.throws(
      () => readLaunch(['--profile', 'leader', '--live'], { ...ENV, RACE_COMMIT8: bad }),
      (err) => /RACE_COMMIT8/.test(err.message) && !err.message.includes(KEY),
    );
  }
});

test('both shipped profiles are inside the approved limits', () => {
  assert.doesNotThrow(() => checkProfile(PROFILES.cautious));
  assert.doesNotThrow(() => checkProfile(PROFILES.leader));
});

test('the exits of both profiles are the ones the user decided on', () => {
  const exits = ({ stopLoss, takeProfit, holdMinutes, splitGuard }) => ({ stopLoss, takeProfit, holdMinutes, splitGuard });
  assert.deepEqual(exits(PROFILES.cautious), { stopLoss: 0.008, takeProfit: 0.015, holdMinutes: 90, splitGuard: 0.008 });
  assert.deepEqual(exits(PROFILES.leader), { stopLoss: 0.03, takeProfit: 0.02, holdMinutes: 480, splitGuard: 0.03 });
});

test('a profile outside the approved limits is refused', () => {
  const { cautious, leader } = PROFILES;
  assert.throws(() => checkProfile({ ...cautious, perCoin: 0.2 }), /perCoin/);
  assert.throws(() => checkProfile({ ...cautious, totalCap: 0.4 }), /totalCap/);
  assert.throws(() => checkProfile({ ...leader, totalCap: 0.95 }), /totalCap/);
  assert.throws(() => checkProfile({ ...leader, totalCap: 0.6 }), /totalCap/, 'three coins of 29% do not fit in 60%');
  assert.throws(() => checkProfile({ ...leader, stopLoss: 0.031 }), /stopLoss/);
  assert.throws(() => checkProfile({ ...leader, takeProfit: 0.021 }), /takeProfit/);
  assert.throws(() => checkProfile({ ...leader, holdMinutes: 481 }), /holdMinutes/);
  assert.throws(() => checkProfile({ ...leader, splitGuard: 0.031 }), /splitGuard/);
});

test('the wider limits are for leader only', () => {
  const { cautious, leader } = PROFILES;
  for (const field of ['stopLoss', 'takeProfit', 'holdMinutes', 'splitGuard']) {
    assert.throws(() => checkProfile({ ...cautious, [field]: leader[field] }), new RegExp(field));
  }
});
