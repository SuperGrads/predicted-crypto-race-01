import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describe, mirror, mppm } from '../bot/stats.mjs';

const near = (got, want, eps) => assert.ok(Math.abs(got - want) < eps, `${got} is not ${want}`);

test('mppm is the race formula: gamma 10, 365 periods, against cash at 4.28% a year', () => {
  // by hand: cash earns 0.0428 / 730 = 0.0000586 in half a day, and 365 times ln(1.0000586) = 0.02140
  near(mppm([0, 0]), -0.0214, 1e-5);
  // by hand: 1.01^-9 = 0.9143398, mean with 1 = 0.9571699, ln = -0.0437744, times -365/9 = 1.77529, less cash
  near(mppm([0.01, 0]), 1.75389, 1e-4);
  assert.ok(mppm([0.01, -0.01]) < mppm([0, 0]), 'the same up and down scores below doing nothing');
});

test('a race has to beat cash to score above zero', () => {
  assert.ok(mppm([0.00011, 0]) < 0);
  assert.ok(mppm([0.00013, 0]) > 0);
});

test('the mirrored market rises where the real one fell, with highs and lows in place', () => {
  const candles = { X: [{ t: 0, o: 100, h: 110, l: 80, c: 90, v: 7 }] };
  const [bar] = mirror(candles).X;
  near(bar.c / bar.o, 100 / 90, 1e-12);
  near(bar.o / bar.h, 80 / 100, 1e-12);
  assert.ok(bar.l <= Math.min(bar.o, bar.c) && bar.h >= Math.max(bar.o, bar.c));
  assert.equal(bar.v, 7);
  assert.equal(candles.X[0].c, 90, 'the original is untouched');
});

test('describe counts what matters for a paid place', () => {
  const run = (equity, more = {}) => ({ equity, splits: [equity / 100_000 - 1, 0], fills: 20, holding: 0, openOrders: 0, entries: 3, problems: 0, ...more });
  const got = describe([run(101_000), run(100_300), run(100_000), run(99_000, { fills: 9 }), run(98_000, { problems: 1 })]);
  assert.equal(got.races, 5);
  near(got.mean, -0.0034, 1e-9);
  assert.equal(got.median, 0);
  assert.equal(got.above(0), 0.4);
  assert.equal(got.above(0.0074), 0.2);
  assert.equal(got.traded, 1);
  near(got.worstSplit, -0.02, 1e-9);
  assert.equal(got.broken, 2, 'too few fills, and a reported problem');
});
