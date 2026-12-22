// One race on a bad day, shared by the two chaos tests. Any call may fail before or after it reached
// the venue, orders are refused for volume, and one order in four kills the process before it hears
// the answer, so that it has to come back with nothing but its journal.
import assert from 'node:assert/strict';
import { VenueError } from '../bot/venue.mjs';
import { COMMIT, bench, calm, dip, memoryJournal } from './helpers.mjs';

const at = (text) => Date.parse(`2026-12-${text}:00Z`);
const CALM_FROM = at('23T08:30');
const CALLS = ['account', 'positions', 'openOrders', 'order', 'findOrder', 'place', 'cancel', 'windowFills'];

function dice(seed) {
  let x = seed;
  return () => (x = Math.imul(x, 48_271) & 0x7fffffff) / 0x7fffffff;
}

const forever = () => new Promise(() => {});

async function badDay(seed, profile) {
  const roll = dice(seed);
  let life = 0;
  let trouble = false;
  let die;
  const flaky = (name) => (paper) => {
    const mine = life;
    return async (...args) => {
      if (mine !== life) return forever(); // a dead process gets no answers
      if (!trouble) return paper[name](...args);
      if (roll() < 0.02) throw new VenueError(`${name}: ECONNRESET`);
      if (name === 'place' && args[0].type === 'market' && roll() < 0.05) {
        return { ...args[0], id: 'refused', status: 'rejected', reason: 'volume_cap', filled_qty: '0' };
      }
      const answer = await paper[name](...args);
      if (name === 'place' && roll() < 0.25) {
        die(); // the order is at the venue, the process never hears of it
        return forever();
      }
      if (roll() < 0.02) throw new VenueError(`${name}: TimeoutError`);
      return answer;
    };
  };
  const wrap = Object.fromEntries(CALLS.map((name) => [name, flaky(name)]));
  const b = await bench({ profile, start: at('22T14:00'), depth: { 'ETH-USD': 6_000 }, wrap });

  const disk = memoryJournal();
  const reboot = async () => {
    life += 1;
    const mine = life;
    const alive = (write) => (...args) => mine === life && write(...args); // nor can it write any more
    b.journal = { events: disk.events, load: disk.load, save: alive(disk.save), event: alive(disk.event) };
    await b.boot().catch(reboot);
  };
  await reboot();

  const seen = { most: 0, crashes: 0, lost: 0 };
  let highest = 0; // equity, so that a loss does not look like more buying
  while (b.clock.now() < at('23T12:00')) {
    await b.clock.sleep(10_000);
    trouble = b.clock.now() < CALM_FROM;
    b.price(Object.fromEntries(Object.entries(b.book).map(([symbol, { bid }]) => [symbol, bid * (1 + 0.0012 * (roll() - 0.5))])));
    b.shape = roll() < 0.5 ? dip : calm;
    const died = new Promise((done) => {
      die = () => done('died');
    });
    if ((await Promise.race([died, b.trader.step().catch(() => {})])) === 'died') {
      seen.crashes += 1;
      seen.lost += Object.keys(disk.load().pending).length;
      await reboot();
    }

    const cost = Object.values(await b.held()).reduce((sum, p) => sum + p.qty * p.avg_cost, 0);
    highest = Math.max(highest, Number((await b.paper.account()).equity));
    seen.most = Math.max(seen.most, cost / highest);
    if (b.clock.now() < CALM_FROM + 60_000 || b.clock.now() > at('23T11:49')) continue;
    const { open } = b.journal.load().engine;
    const stops = await b.stops();
    for (const { symbol, qty } of Object.values(await b.held())) {
      if (open[symbol].floor) continue;
      assert.deepEqual(stops.filter((s) => s.symbol === symbol).map((s) => s.qty), [qty], `one full stop for ${symbol}`);
    }
  }
  return { b, seen };
}

export async function surviveBadDays(profile, seeds) {
  let crashes = 0;
  let lost = 0;
  for (const seed of seeds) {
    const { b, seen } = await badDay(seed, profile);
    crashes += seen.crashes;
    lost += seen.lost;
    const name = `${profile.name}, seed ${seed}`;
    assert.deepEqual(await b.held(), {}, `${name}: flat at the end`);
    assert.deepEqual(await b.stops(), [], `${name}: no order left`);
    assert.deepEqual(b.journal.load().pending, {}, `${name}: every order accounted for`);
    assert.ok(seen.most <= profile.totalCap * 1.002, `${name}: ${seen.most} deployed`);
    assert.ok((await b.paper.windowFills()) >= 10, `${name}: fills`);
    const orders = await b.orders();
    assert.ok(orders.every((o) => o.client_order_id.startsWith(`mf1.${COMMIT}.`)), name);
    assert.equal(new Set(await b.numbers()).size, orders.length, `${name}: no number used twice`);
    assert.ok(!b.journal.events.some((e) => e.reason === 'idempotency_conflict'), `${name}: no number reused`);
  }
  // the test must not be too kind
  assert.ok(crashes >= 2 * seeds.length, `only ${crashes} crashes`);
  assert.ok(lost >= crashes, `only ${lost} orders in the air at ${crashes} crashes`);
}
