import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PROFILES, UNIVERSE } from '../bot/config.mjs';
import { prepare, simulateRace } from '../bot/simulate.mjs';

const MIN = 60_000;
const OPEN = Date.parse('2026-11-02T12:00:00Z'); // the window starts here, 12 hours of history before it
const HISTORY = 720;
const START = { 'BTC-USD': 45_000, 'ETH-USD': 1_600, 'SOL-USD': 50, 'XRP-USD': 0.75, 'BNB-USD': 440 };

// Small repeatable random numbers, so that a failure can be run again.
function dice(seed) {
  let x = seed * 2_654_435_761;
  return () => {
    x = (x + 0x6d2b79f5) | 0;
    let t = Math.imul(x ^ (x >>> 15), 1 | x);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

// 36 hours of 1-minute candles per coin. move(symbol, minute) is the return of that minute.
function market(move) {
  const candles = {};
  for (const symbol of UNIVERSE) {
    let price = START[symbol];
    candles[symbol] = Array.from({ length: HISTORY + 1_440 }, (_, i) => {
      const o = price;
      price *= 1 + move(symbol, i - HISTORY);
      return { t: OPEN + (i - HISTORY) * MIN, o, h: Math.max(o, price) * 1.0001, l: Math.min(o, price) * 0.9999, c: price, v: 1 + ((i * 7) % 5) };
    });
  }
  return prepare(candles);
}

function randomMarket(seed, size) {
  const roll = dice(seed);
  let shared = 0;
  let minute = null;
  return market((symbol, i) => {
    if (i !== minute) {
      minute = i;
      shared = roll() - 0.5;
    }
    return size * (1.6 * shared + 1.2 * (roll() - 0.5));
  });
}

test('on random prices, calm and wild, every rule of the race holds', async () => {
  for (const [seed, size] of [[1, 0.001], [2, 0.001], [3, 0.002], [4, 0.002], [5, 0.004], [6, 0.004]]) {
    for (const profile of Object.values(PROFILES)) {
      const run = await simulateRace(randomMarket(seed, size), HISTORY, profile, { late: 150 });
      const name = `${profile.name}, seed ${seed}`;
      const { orders, events } = run;
      assert.ok(run.fills >= 10, `${name}: only ${run.fills} fills`);
      assert.equal(run.holding, 0, `${name}: flat at the end`);
      assert.equal(run.openOrders, 0, `${name}: no order left`);
      // at cost over current equity, which a loss makes a little larger; a fourth coin would show
      assert.ok(run.peak > 0 && run.peak <= profile.totalCap * 1.03, `${name}: ${run.peak} deployed`);
      assert.deepEqual(events.filter((e) => e.type === 'problem' || e.reason === 'cash_only'), [], name);
      assert.equal(new Set(orders.map((o) => o.client_order_id)).size, orders.length, name);
      const late = orders.filter((o) => o.side === 'buy' && Number(o.notional) > 20 && Date.parse(o.accepted_at) >= Date.parse('2026-12-23T10:21:00Z'));
      assert.deepEqual(late, [], name);
      const floor = 1 - 2 * (profile.splitGuard + 0.006); // two guards, each with room for slippage and fees
      assert.ok(run.equity / 100_000 > floor, `${name}: ended at ${run.equity}`);
    }
  }
});

test('in a steady fall the filter keeps the bot out and the fill floor makes the count', async () => {
  const falling = market(() => -0.0003);
  for (const profile of Object.values(PROFILES)) {
    const run = await simulateRace(falling, HISTORY, profile, { late: 0 });
    assert.equal(run.fills, 12, profile.name);
    assert.ok(run.equity > 99_990 && run.equity < 100_000, `${profile.name} ${run.equity}`);
  }
});

test('one basket that reaches its target earns what the arithmetic says', async () => {
  // Everything creeps up, so the filter stays open and nothing is cheap. All but BTC dip 0.8% from
  // 13:00 to 13:20 and climb 2.4% over the next hour.
  const wave = (symbol, i) => {
    if (symbol !== 'BTC-USD' && i >= 60 && i < 80) return -0.0004;
    if (symbol !== 'BTC-USD' && i >= 80 && i < 140) return 0.0004;
    return 0.00001;
  };
  const run = await simulateRace(market(wave), HISTORY, PROFILES.leader, { late: 0 });
  const entries = run.events.filter((e) => e.type === 'buy' && !e.floor);
  assert.equal(entries.length, 3);
  // 88% of equity gains 1.5% and pays 0.1% twice, plus about 1 bp of slippage and the spread per side
  const expected = 0.88 * (0.015 - 0.002);
  assert.ok(Math.abs(run.equity / 100_000 - 1 - expected) < 0.0005, `${run.equity} against ${expected}`);
  assert.ok(Math.abs(run.splits[0] - (run.equity / 100_000 - 1)) < 1e-9 && run.splits[1] === 0, 'all of it in the first split');
});

test('a price that jumps far over the target is sold at the target, not at the top', async () => {
  const jump = (symbol, i) => {
    if (symbol !== 'BTC-USD' && i >= 60 && i < 80) return -0.0004;
    if (symbol !== 'BTC-USD' && i >= 80 && i < 90) return 0.0004;
    if (symbol !== 'BTC-USD' && i === 110) return 0.05;
    return 0.00001;
  };
  const run = await simulateRace(market(jump), HISTORY, PROFILES.leader, { late: 0 });
  assert.equal(run.events.filter((e) => e.type === 'close' && e.reason === 'take profit').length, 3);
  const expected = 0.88 * (0.015 - 0.002);
  assert.ok(Math.abs(run.equity / 100_000 - 1 - expected) < 0.0005, `${run.equity} against ${expected}`);
});
