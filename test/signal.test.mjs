import assert from 'node:assert/strict';
import { test } from 'node:test';
import { coinSignal, marketBlocked } from '../bot/signal.mjs';

const MIN = 60_000;
// Candles whose close follows price(minute); each opens at the previous close.
const series = (n, price, v = () => 1) =>
  Array.from({ length: n }, (_, i) => {
    const o = price(Math.max(i - 1, 0)), c = price(i);
    return { t: i * MIN, o, h: Math.max(o, c), l: Math.min(o, c), c, v: v(i) };
  });

test('a dip followed by a rising 5-minute candle gives a negative z and up = true', () => {
  // flat at 100, falls to 98 over minutes 380-394, then climbs in 395-399
  const s = coinSignal(series(400, (i) => (i < 380 ? 100 + (i % 2) * 0.1 : i < 395 ? 100 - (i - 379) * 0.13 : 98.05 + (i - 394) * 0.05)));
  assert.equal(s.barEnd, 400 * MIN);
  assert.equal(s.z.length, 3);
  assert.ok(Math.min(...s.z) < -1.2, `z ${s.z}`);
  assert.equal(s.up, true);
  assert.ok(Math.min(...s.rsi) < 30, `rsi ${s.rsi}`);
});

test('up needs a close above the open and above the previous close', () => {
  const base = series(400, (i) => 100 + (i % 2) * 0.1);
  const last = (o, c) => { // rewrite the last 5-minute bar only
    const k = structuredClone(base);
    for (let i = 395; i < 400; i++) Object.assign(k[i], { o: i === 395 ? o : c, c, h: Math.max(o, c), l: Math.min(o, c) });
    return coinSignal(k).up;
  };
  assert.equal(last(100, 101), true);
  assert.equal(last(101, 100.9), false, 'closed under its open');
  assert.equal(last(99, 100), false, 'green, but under the previous close of 100.1');
});

test('the signal is read at the last closed 5-minute bar, later minutes change nothing', () => {
  const k = series(403, (i) => 100 + Math.sin(i / 9));
  const crash = structuredClone(k);
  for (let i = 400; i < 403; i++) Object.assign(crash[i], { c: 50, l: 50 });
  assert.deepEqual(coinSignal(crash), coinSignal(k));
});

test('too little history gives no signal rather than a bad one', () => {
  assert.equal(coinSignal(series(249, (i) => 100 + (i % 3))), null);
  assert.notEqual(coinSignal(series(255, (i) => 100 + (i % 3))), null);
});

test('a hole in the last bars gives no signal', () => {
  const k = series(400, (i) => 100 + (i % 3));
  k.splice(396, 1);
  assert.notEqual(coinSignal(k)?.barEnd, 400 * MIN);
});

test('the market is blocked when BTC lost more than 1% in an hour', () => {
  // long rise, so the EMA rule cannot be what blocks; the fall comes in the last minutes of an unclosed 15m bar
  const up = (i) => 100 + i * 0.02;
  const fall = (pct) => series(614, (i) => (i < 610 ? up(i) : up(553) * (1 - pct)));
  assert.equal(marketBlocked(fall(0.012)), true);
  assert.equal(marketBlocked(fall(0.009)), false);
});

test('the market is blocked under a falling 15-minute EMA and open above it', () => {
  assert.equal(marketBlocked(series(600, (i) => 100 - i * 0.002)), true, 'slow slide');
  assert.equal(marketBlocked(series(600, (i) => 100 + i * 0.002)), false, 'slow rise');
});

test('a bounce above a falling EMA is not blocked', () => {
  assert.equal(marketBlocked(series(600, (i) => (i < 585 ? 100 - i * 0.002 : 99.6))), false);
});

test('without enough BTC history the answer is unknown', () => {
  assert.equal(marketBlocked(series(200, () => 100)), null);
});
