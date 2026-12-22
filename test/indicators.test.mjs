import assert from 'node:assert/strict';
import { test } from 'node:test';
import { aggregate, ema, rsi, vwapZ } from '../bot/indicators.mjs';

const MIN = 60_000;
const near = (got, want, eps = 1e-9) => assert.ok(Math.abs(got - want) < eps, `${got} is not ${want}`);
const flat = (minute, price, v = 1) => ({ t: minute * MIN, o: price, h: price, l: price, c: price, v });

test('aggregate keeps only whole bars on the clock grid', () => {
  // minutes 3 to 14: 3-4 is a leading part, 5-9 and 10-14 are whole
  const candles = Array.from({ length: 12 }, (_, i) => ({ t: (i + 3) * MIN, o: i, h: i + 0.5, l: i - 0.5, c: i + 0.2, v: 2 }));
  assert.deepEqual(aggregate(candles, 5), [
    { t: 5 * MIN, o: 2, h: 6.5, l: 1.5, c: 6.2, v: 10 },
    { t: 10 * MIN, o: 7, h: 11.5, l: 6.5, c: 11.2, v: 10 },
  ]);
});

test('aggregate drops an unfinished last bar', () => {
  const candles = Array.from({ length: 8 }, (_, i) => flat(i, 10));
  assert.equal(aggregate(candles, 5).length, 1);
});

test('aggregate drops a bar with a missing minute instead of inventing it', () => {
  const candles = [0, 1, 2, 4, 5, 6, 7, 8, 9].map((m) => flat(m, 10));
  assert.deepEqual(aggregate(candles, 5).map((b) => b.t), [5 * MIN]);
});

test('ema starts at the first value and weighs 2/(n+1)', () => {
  assert.deepEqual(ema([1, 2, 3], 3), [1, 1.5, 2.25]);
});

test('rsi follows Wilder smoothing', () => {
  // moves +1, -0.5, +1 with period 2: averages 0.5/0.25, then 0.75/0.125
  const got = rsi([10, 11, 10.5, 11.5], 2);
  near(got[2], 100 - 100 / (1 + 2));
  near(got[3], 100 - 100 / (1 + 6));
});

test('rsi is 100 when only rising, 0 when only falling, 50 before there is enough data', () => {
  assert.equal(rsi([1, 2, 3, 4], 2)[3], 100);
  assert.equal(rsi([4, 3, 2, 1], 2)[3], 0);
  assert.equal(rsi([4, 3, 2, 1], 2)[1], 50);
});

test('vwapZ measures the last close in volume-weighted sigmas', () => {
  // price 10 x1 and 20 x3: mean 17.5, variance 325 - 306.25 = 18.75
  near(vwapZ([flat(0, 10, 1), flat(1, 20, 3)]), 2.5 / Math.sqrt(18.75));
});

test('vwapZ is null when nothing traded or the price never moved', () => {
  assert.equal(vwapZ([flat(0, 10, 0), flat(1, 20, 0)]), null);
  assert.equal(vwapZ([flat(0, 10), flat(1, 10)]), null);
  assert.equal(vwapZ([]), null);
});
