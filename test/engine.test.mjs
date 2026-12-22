import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PROFILES } from '../bot/config.mjs';
import { decide, newState } from '../bot/engine.mjs';

const { cautious, leader } = PROFILES;
const MIN = 60_000;
const at = (text) => Date.parse(`2026-12-${text}:00Z`);
const NOON = at('22T14:00'); // a bar boundary inside the first split
const COINS = ['BTC-USD', 'ETH-USD', 'SOL-USD', 'XRP-USD'];
const each = (make) => Object.fromEntries(COINS.map((s, i) => [s, make(s, i)]));

const calm = (barEnd) => ({ barEnd, z: [0.5, 0.5, 0.5], rsi: [50, 50, 50], up: true });
const dip = (barEnd) => ({ barEnd, z: [-0.8, -1.5, -0.9], rsi: [45, 40, 45], up: true });

// Flat account, good prices, no pullback anywhere. Each test changes what it is about.
function view(now, changes = {}) {
  const barEnd = Math.floor(now / (5 * MIN)) * 5 * MIN;
  return {
    now,
    equity: 100_000,
    positions: {},
    bids: each(() => 100),
    usable: each(() => true),
    signals: each(() => calm(barEnd)),
    blocked: false,
    fills: 0,
    ...changes,
  };
}
const allDip = (now) => ({ signals: each(() => dip(Math.floor(now / (5 * MIN)) * 5 * MIN)) });
const held = (cost, opened = NOON) => ({ qty: '10', cost, opened });
const symbols = (list) => list.map((x) => x.symbol);

test('cautious buys the one coin that pulled back, 11.5% of equity', () => {
  const v = view(NOON);
  v.signals['SOL-USD'] = dip(NOON);
  const { buys, closes } = decide(newState(NOON - 60 * MIN, 100_000), v, cautious);
  assert.deepEqual(symbols(buys), ['SOL-USD']);
  assert.equal(Math.round(buys[0].usd), 11_500);
  assert.deepEqual(closes, []);
});

test('cautious accepts an oversold RSI in place of the VWAP pullback, leader does not', () => {
  const oversold = { barEnd: NOON, z: [-0.5, -0.5, -0.5], rsi: [31, 29, 35], up: true };
  const v = () => view(NOON, { signals: each(() => ({ ...oversold })) });
  assert.equal(decide(newState(NOON - 60 * MIN, 100_000), v(), cautious).buys.length, 3);
  assert.equal(decide(newState(NOON - 60 * MIN, 100_000), v(), leader).buys.length, 0);
});

test('a pullback without a confirming candle is not bought', () => {
  const v = view(NOON);
  v.signals['SOL-USD'] = { ...dip(NOON), up: false };
  assert.deepEqual(decide(newState(NOON - 60 * MIN, 100_000), v, cautious).buys, []);
});

test('cautious never goes over three coins or 34.5% of equity', () => {
  const state = newState(NOON - 60 * MIN, 100_000);
  const { buys } = decide(state, view(NOON, allDip(NOON)), cautious);
  assert.equal(buys.length, 3);
  assert.ok(buys.reduce((sum, b) => sum + b.usd, 0) <= 34_500.01);

  // two coins of 11,500 held already: room for one more only
  const other = newState(NOON - 60 * MIN, 100_000);
  const positions = { 'BTC-USD': held(1150), 'ETH-USD': held(1150) };
  const v = view(NOON, { ...allDip(NOON), positions, bids: each(() => 1150) });
  assert.deepEqual(symbols(decide(other, v, cautious).buys), ['SOL-USD']);
});

test('leader buys ETH, SOL and XRP together, 88% of equity', () => {
  const { buys } = decide(newState(NOON - 60 * MIN, 100_000), view(NOON, allDip(NOON)), leader);
  assert.deepEqual(symbols(buys), ['ETH-USD', 'SOL-USD', 'XRP-USD']);
  assert.equal(Math.round(buys.reduce((sum, b) => sum + b.usd, 0)), 88_000);
});

test('leader buys once three of the four coins turned up, not with two', () => {
  const bought = (falling) => {
    const v = view(NOON, allDip(NOON));
    for (const s of COINS.slice(0, falling)) v.signals[s].up = false;
    return decide(newState(NOON - 60 * MIN, 100_000), v, leader).buys.length;
  };
  assert.equal(bought(1), 3);
  assert.equal(bought(2), 0);
});

test('the leader basket is all or nothing: one unusable price stops it', () => {
  const v = view(NOON, allDip(NOON));
  v.usable['XRP-USD'] = false;
  assert.deepEqual(decide(newState(NOON - 60 * MIN, 100_000), v, leader).buys, []);
});

test('no buying when BTC falls hard, or when that is unknown', () => {
  for (const blocked of [true, null]) {
    for (const profile of [cautious, leader]) {
      const v = view(NOON, { ...allDip(NOON), blocked });
      assert.deepEqual(decide(newState(NOON - 60 * MIN, 100_000), v, profile).buys, [], `${profile.name} ${blocked}`);
    }
  }
});

test('no buying in a coin whose two price sources do not agree', () => {
  const v = view(NOON, allDip(NOON));
  v.usable['BTC-USD'] = false;
  assert.deepEqual(symbols(decide(newState(NOON - 60 * MIN, 100_000), v, cautious).buys), ['ETH-USD', 'SOL-USD', 'XRP-USD']);
});

test('each 5-minute bar is judged once', () => {
  const state = newState(NOON - 60 * MIN, 100_000);
  decide(state, view(NOON), cautious); // nothing to buy at this bar
  const later = view(NOON + 20_000);
  later.signals['SOL-USD'] = dip(NOON); // the same bar again, now looking different
  assert.deepEqual(decide(state, later, cautious).buys, []);
});

test('a late candle feed is given 30 seconds before the bar is judged without it', () => {
  const state = newState(NOON - 60 * MIN, 100_000);
  const make = (now) => {
    const v = view(now, allDip(NOON));
    v.signals['BTC-USD'] = calm(NOON - 5 * MIN);
    return v;
  };
  assert.equal(decide(state, make(NOON + 5_000), leader).buys.length, 0);
  assert.equal(decide(state, make(NOON + 31_000), leader).buys.length, 3);
});

test('signals from an old bar are never used', () => {
  const v = view(NOON + 6 * MIN, { signals: each(() => dip(NOON)) });
  assert.deepEqual(decide(newState(NOON - 60 * MIN, 100_000), v, cautious).buys, []);
});

test('after a long wait a price at or under VWAP is enough', () => {
  const mild = (end) => ({ barEnd: end, z: [0.3, -0.1, 0.2], rsi: [50, 50, 50], up: true });
  const run = (profile, waited) => {
    const v = view(NOON, { signals: each(() => mild(NOON)) });
    return decide(newState(NOON - waited * MIN, 100_000), v, profile).buys.length;
  };
  assert.equal(run(leader, 119), 0);
  assert.equal(run(leader, 120), 3);
  assert.equal(run(cautious, 179), 0);
  assert.equal(run(cautious, 180), 3);
});

test('stop loss, take profit and time stop close a position', () => {
  const cases = [
    [leader, 97.01, 5, undefined],
    [leader, 97.0, 5, 'stop loss'],
    [leader, 101.99, 5, undefined],
    [leader, 102.01, 5, 'take profit'],
    [leader, 100.2, 479, undefined],
    [leader, 100.2, 480, 'time stop'],
    [cautious, 99.21, 5, undefined],
    [cautious, 99.2, 5, 'stop loss'],
    [cautious, 101.49, 5, undefined],
    [cautious, 101.51, 5, 'take profit'],
    [cautious, 100.2, 89, undefined],
    [cautious, 100.2, 90, 'time stop'],
  ];
  for (const [profile, bid, minutes, reason] of cases) {
    const state = newState(NOON - 60 * MIN, 100_000);
    const v = view(NOON + minutes * MIN, { positions: { 'ETH-USD': held(100) }, bids: each(() => bid) });
    const { closes } = decide(state, v, profile);
    assert.equal(closes[0]?.reason, reason, `${profile.name} bid ${bid} after ${minutes} min`);
  }
});

test('a close that was started is finished even if the price moves back', () => {
  const state = newState(NOON - 60 * MIN, 100_000);
  const positions = { 'ETH-USD': held(100) };
  assert.equal(decide(state, view(NOON + 5 * MIN, { positions, bids: each(() => 96.9) }), leader).closes.length, 1);
  const again = decide(state, view(NOON + 5 * MIN + 5_000, { positions, bids: each(() => 100) }), leader);
  assert.deepEqual(again.closes, [{ symbol: 'ETH-USD', reason: 'stop loss' }]);
});

test('a position without any price is still closed by the clock', () => {
  const v = view(NOON + 481 * MIN, { positions: { 'ETH-USD': held(100) }, bids: each(() => null), usable: each(() => false) });
  assert.equal(decide(newState(NOON - 60 * MIN, 100_000), v, leader).closes[0].reason, 'time stop');
});

test('the split guard flattens, and blocks entries until the next split', () => {
  const state = newState(NOON - 60 * MIN, 100_000);
  decide(state, view(NOON), leader);
  const positions = { 'ETH-USD': held(100), 'SOL-USD': held(100) };
  const hit = decide(state, view(NOON + 7 * MIN, { positions, equity: 96_999 }), leader);
  assert.deepEqual(hit.closes, [
    { symbol: 'ETH-USD', reason: 'split guard' },
    { symbol: 'SOL-USD', reason: 'split guard' },
  ]);
  const later = NOON + 200 * MIN;
  assert.deepEqual(decide(state, view(later, { ...allDip(later), equity: 96_990 }), leader).buys, []);
  const next = at('23T00:05');
  assert.equal(decide(state, view(next, { ...allDip(next), equity: 96_990 }), leader).buys.length, 3);
});

test('the guard measures from the start of the split, not of the race', () => {
  const state = newState(NOON, 100_000);
  decide(state, view(NOON), leader);
  const night = at('23T00:01');
  decide(state, view(night, { equity: 99_200 }), leader); // new split starts at 99,200
  const positions = { 'ETH-USD': held(100, night) };
  assert.equal(decide(state, view(night + MIN, { positions, equity: 96_300 }), leader).closes.length, 0); // -2.92%
  assert.equal(decide(state, view(night + 2 * MIN, { positions, equity: 96_200 }), leader).closes.length, 1); // -3.02%
});

test('once flat with the gain banked, nothing more is opened in the race', () => {
  const state = newState(NOON - 60 * MIN, 100_000);
  const gain = { equity: 100_250 };
  const positions = { 'ETH-USD': held(100) };
  // still holding: not banked yet, so the position is simply kept
  assert.deepEqual(decide(state, view(NOON, { ...gain, positions }), leader).closes, []);
  decide(state, view(NOON + 5 * MIN, gain), leader);
  for (const now of [NOON + 300 * MIN, at('23T03:00')]) {
    assert.deepEqual(decide(state, view(now, { ...allDip(now), equity: 100_200 }), leader).buys, []);
  }
});

test('a gain that is only on paper is not banked', () => {
  const state = newState(NOON - 60 * MIN, 100_000);
  decide(state, view(NOON, { equity: 100_400, positions: { 'ETH-USD': held(100) } }), leader);
  decide(state, view(NOON + 5 * MIN, { equity: 100_100 }), leader); // closed for less
  const later = NOON + 40 * MIN;
  assert.equal(decide(state, view(later, { ...allDip(later), equity: 100_100 }), leader).buys.length, 3);
});

test('a new split allows three entries again', () => {
  const state = newState(NOON - 60 * MIN, 100_000);
  for (let i = 0; i < 3; i++) {
    const now = at('22T21:00') + i * 40 * MIN;
    decide(state, view(now, allDip(now)), leader);
    decide(state, view(now + 5 * MIN), leader);
  }
  const before = at('22T23:55');
  const after = at('23T00:00');
  assert.equal(decide(state, view(before, allDip(before)), leader).buys.length, 0);
  assert.equal(decide(state, view(after, allDip(after)), leader).buys.length, 3);
});

test('cautious counts the coins it already sold in this split', () => {
  const state = newState(NOON - 60 * MIN, 100_000);
  const first = view(NOON);
  for (const s of ['BTC-USD', 'ETH-USD']) first.signals[s] = dip(NOON);
  assert.equal(decide(state, first, cautious).buys.length, 2);
  decide(state, view(NOON + 5 * MIN), cautious); // both are gone
  const later = NOON + 40 * MIN;
  assert.equal(decide(state, view(later, allDip(later)), cautious).buys.length, 1);
});

test('a pause of 30 minutes follows a close', () => {
  const state = newState(NOON - 60 * MIN, 100_000);
  decide(state, view(NOON, { positions: { 'ETH-USD': held(100) } }), leader);
  decide(state, view(NOON + 5 * MIN), leader); // the position is gone
  const early = NOON + 30 * MIN;
  const late = NOON + 35 * MIN;
  assert.equal(decide(state, view(early, allDip(early)), leader).buys.length, 0);
  assert.equal(decide(state, view(late, allDip(late)), leader).buys.length, 3);
});

test('at most three entries in one split', () => {
  for (const profile of [leader, cautious]) {
    const state = newState(NOON - 60 * MIN, 100_000);
    let entries = 0;
    for (let now = NOON; now < at('22T23:50'); now += 40 * MIN) {
      entries += decide(state, view(now, allDip(now)), profile).buys.length; // each one is gone by the next look
    }
    assert.equal(entries, profile === leader ? 9 : 3, profile.name);
  }
});

test('nothing is opened in the last 100 minutes and all is closed 10 minutes before the end', () => {
  const state = () => newState(at('23T09:00'), 100_000);
  const count = (now) => decide(state(), view(now, { ...allDip(now), fills: 20 }), leader).buys.length;
  assert.equal(count(at('23T10:15')), 3);
  assert.equal(count(at('23T10:20')), 0);
  const positions = { 'ETH-USD': held(100, at('23T11:00')) };
  assert.equal(decide(state(), view(at('23T11:49'), { positions, fills: 20 }), leader).closes.length, 0);
  assert.equal(decide(state(), view(at('23T11:50'), { positions, fills: 20 }), leader).closes[0].reason, 'race end');
});

test('the fill floor trades $20 round trips from 09:00Z until there are 12 fills', () => {
  const state = newState(at('23T08:00'), 100_000);
  const start = at('23T09:01');
  assert.deepEqual(decide(state, view(at('23T08:59'), { fills: 2 }), leader).buys, []);
  assert.deepEqual(decide(state, view(start, { fills: 2 }), leader).buys, [{ symbol: 'BTC-USD', usd: 20, floor: true }]);

  const positions = { 'BTC-USD': held(100, start) };
  assert.deepEqual(decide(state, view(start + MIN, { fills: 3, positions }), leader).closes, []);
  assert.deepEqual(decide(state, view(start + 2 * MIN, { fills: 3, positions }), leader).closes, [{ symbol: 'BTC-USD', reason: 'fill floor' }]);
  assert.deepEqual(decide(state, view(start + 3 * MIN, { fills: 4 }), leader).buys, [], 'two minutes between orders');
  assert.equal(decide(state, view(start + 4 * MIN, { fills: 4 }), leader).buys.length, 1);

  // past 10 it goes on to 12, then stops, and the last holding is still sold
  assert.equal(decide(state, view(start + 6 * MIN, { fills: 10, positions }), leader).closes.length, 1);
  assert.equal(decide(state, view(start + 8 * MIN, { fills: 11 }), leader).buys.length, 1);
  assert.equal(decide(state, view(start + 10 * MIN, { fills: 12, positions }), leader).closes.length, 1);
  assert.deepEqual(decide(state, view(start + 14 * MIN, { fills: 13 }), leader).buys, []);
});

test('nothing is bought before the race window opens', () => {
  for (const profile of [leader, cautious]) {
    const now = at('22T11:55');
    assert.deepEqual(decide(newState(at('22T09:00'), 100_000), view(now, allDip(now)), profile).buys, [], profile.name);
  }
});

test('the fill floor does nothing when there are enough fills or the count is unknown', () => {
  for (const fills of [10, 14, null]) {
    assert.deepEqual(decide(newState(at('23T08:00'), 100_000), view(at('23T09:05'), { fills }), leader).buys, [], String(fills));
  }
});

test('the fill floor still works after the split guard or the bank stopped trading', () => {
  const state = newState(at('23T08:00'), 100_000);
  decide(state, view(at('23T08:00')), leader);
  decide(state, view(at('23T08:10'), { equity: 96_900 }), leader);
  assert.equal(state.guarded, true);
  assert.equal(decide(state, view(at('23T09:05'), { fills: 4, equity: 96_900 }), leader).buys.length, 1);
  // and the guard does not sell the small holding at once
  const positions = { 'BTC-USD': held(100, at('23T09:05')) };
  assert.deepEqual(decide(state, view(at('23T09:06'), { fills: 5, equity: 96_900, positions }), leader).closes, []);
});

test('the fill floor leaves a coin that is already held alone', () => {
  const state = newState(at('23T08:00'), 100_000);
  const positions = { 'BTC-USD': held(100, at('23T08:40')) };
  const { buys } = decide(state, view(at('23T09:05'), { fills: 4, positions }), cautious);
  assert.deepEqual(symbols(buys), ['ETH-USD']);
});

test('the fill floor stays out of the way of the strategy', () => {
  // its 20 dollars take no room from the third coin
  const state = newState(at('23T09:00'), 100_000);
  const now = at('23T09:05');
  decide(state, view(now - MIN, { fills: 2 }), cautious);
  const positions = { 'BTC-USD': { qty: '0.2', cost: 100, opened: now }, 'ETH-USD': held(1150, now), 'SOL-USD': held(1150, now) };
  const v = view(now, { ...allDip(now), positions, bids: each(() => 1150), fills: 3 });
  assert.deepEqual(symbols(decide(state, v, cautious).buys), ['XRP-USD']);

  // and selling them starts no pause
  const other = newState(at('23T07:00'), 100_000);
  decide(other, view(now - MIN, { fills: 2 }), leader);
  assert.equal(decide(other, view(now, { ...allDip(now), fills: 3 }), leader).buys.filter((b) => !b.floor).length, 3);
});

test('state survives a restart through JSON with the same decisions', () => {
  const state = newState(NOON - 60 * MIN, 100_000);
  decide(state, view(NOON, allDip(NOON)), leader);
  const copy = JSON.parse(JSON.stringify(state));
  const positions = { 'ETH-USD': held(100), 'SOL-USD': held(100) };
  const v = () => view(NOON + 6 * MIN, { positions, equity: 96_950 });
  assert.deepEqual(decide(copy, v(), leader), decide(state, v(), leader));
  assert.equal(copy.guarded, true);
});

test('a holding the journal does not know is adopted from the venue time', () => {
  const v = view(NOON + 485 * MIN, { positions: { 'SOL-USD': held(100, NOON) } });
  assert.equal(decide(newState(NOON + 484 * MIN, 100_000), v, leader).closes[0].reason, 'time stop');
});
