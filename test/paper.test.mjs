import assert from 'node:assert/strict';
import { test } from 'node:test';
import { marketBuy, marketSell, stopSell } from '../bot/orders.mjs';
import { createPaper } from '../bot/paper.mjs';
import { fakeClock } from './helpers.mjs';

const START = Date.parse('2026-12-22T14:00:00Z');
let n = 0;
const id = () => `mf1.00000000.${(n += 1)}`;
const quote = (bid, ask = bid) => ({ bid, ask, usable: true });

// Slippage off and round prices, so that every figure below can be checked by hand.
function setup(options = {}) {
  const clock = fakeClock(START);
  const paper = createPaper({ clock, slip: 0, ...options });
  paper.mark({ 'ETH-USD': quote(1_600), 'SOL-USD': quote(50) });
  const run = async (order) => {
    const { id: orderId } = await paper.place(order);
    await clock.sleep(300);
    return paper.order(orderId);
  };
  return { clock, paper, run };
}

test('a buy costs its notional plus 10 bps and is marked at the bid', async () => {
  const { paper, run } = setup();
  paper.mark({ 'ETH-USD': quote(1_600, 1_601) });
  const order = await run(marketBuy({ id: id(), symbol: 'ETH-USD', notional: 16_010 }));
  assert.equal(order.status, 'filled');
  assert.equal(order.filled_qty, '10.00000000');
  assert.equal(Number(order.avg_fill_price), 1_601);
  const [position] = await paper.positions();
  assert.equal(position.qty, '10.00000000');
  assert.equal(Number(position.avg_cost), 1_601);
  assert.equal(Number(position.mark_price), 1_600);
  const account = await paper.account();
  assert.ok(Math.abs(Number(account.cash) - (100_000 - 16_010 * 1.001)) < 1e-6);
  assert.ok(Math.abs(Number(account.equity) - (100_000 - 16.01 - 10)) < 1e-6);
});

test('nothing fills before the 250 ms delay has passed', async () => {
  const { paper, clock } = setup();
  const { id: orderId, status } = await paper.place(marketBuy({ id: id(), symbol: 'ETH-USD', notional: 1_600 }));
  assert.equal(status, 'accepted');
  await clock.sleep(200);
  assert.equal((await paper.order(orderId)).status, 'accepted');
  await clock.sleep(100);
  assert.equal((await paper.order(orderId)).status, 'filled');
});

test('selling the exact quantity closes the position', async () => {
  const { paper, run } = setup();
  await run(marketBuy({ id: id(), symbol: 'ETH-USD', notional: 1_234.56 }));
  const [{ qty }] = await paper.positions();
  await run(marketSell({ id: id(), symbol: 'ETH-USD', qty }));
  assert.deepEqual(await paper.positions(), []);
  assert.equal(await paper.windowFills(), 2);
});

test('a second buy averages the cost, a partial sell keeps it', async () => {
  const { paper, run } = setup();
  await run(marketBuy({ id: id(), symbol: 'SOL-USD', notional: 500 })); // 10 at 50
  paper.mark({ 'SOL-USD': quote(100) });
  await run(marketBuy({ id: id(), symbol: 'SOL-USD', notional: 1_000 })); // 10 at 100
  assert.equal(Number((await paper.positions())[0].avg_cost), 75);
  await run(marketSell({ id: id(), symbol: 'SOL-USD', qty: '5' }));
  const [position] = await paper.positions();
  assert.equal(position.qty, '15.00000000');
  assert.equal(Number(position.avg_cost), 75);
});

test('selling more than is held is refused the way the venue does it', async () => {
  const { paper, run } = setup();
  await assert.rejects(paper.place(marketSell({ id: id(), symbol: 'ETH-USD', qty: '1' })), (e) => e.refused && e.code === 'cash_only');
  await run(marketBuy({ id: id(), symbol: 'ETH-USD', notional: 1_600 }));
  await assert.rejects(
    paper.place(marketSell({ id: id(), symbol: 'ETH-USD', qty: '1.00000001' })),
    (e) => e.code === 'cash_only' && e.details.max_qty === '1.00000000',
  );
});

test('a buy beyond the cash is refused', async () => {
  const { paper } = setup();
  await assert.rejects(paper.place(marketBuy({ id: id(), symbol: 'ETH-USD', notional: 99_950 })), (e) => e.code === 'insufficient_buying_power');
});

test('an order larger than the displayed size fills in part', async () => {
  const { run } = setup({ depth: { 'ETH-USD': 8_000 } });
  const order = await run(marketBuy({ id: id(), symbol: 'ETH-USD', notional: 20_000 }));
  assert.equal(order.status, 'cancelled');
  assert.equal(order.reason, 'market_window_over');
  assert.equal(order.filled_qty, '5.00000000');
});

test('a stop waits, fills at its price when crossed, and at the bid when it came too late', async () => {
  for (const path of [[1_590, 1_580], [1_584], [1_550]]) {
    const fill = 1_584;
    const { paper, run } = setup();
    await run(marketBuy({ id: id(), symbol: 'ETH-USD', notional: 1_600 }));
    const stop = await run(stopSell({ id: id(), symbol: 'ETH-USD', qty: '1.00000000', stopPrice: 1_584, tick: '0.01' }));
    assert.equal(stop.status, 'accepted');
    assert.equal((await paper.openOrders()).length, 1);
    for (const price of path) paper.mark({ 'ETH-USD': quote(price) });
    const done = await paper.order(stop.id);
    assert.equal(done.status, 'filled');
    assert.equal(Number(done.avg_fill_price), fill);
    assert.deepEqual(await paper.positions(), []);
  }
  // placed when the price is already below it: the bid is all there is
  const { paper, run } = setup();
  await run(marketBuy({ id: id(), symbol: 'ETH-USD', notional: 1_600 }));
  paper.mark({ 'ETH-USD': quote(1_570) });
  const late = await run(stopSell({ id: id(), symbol: 'ETH-USD', qty: '1.00000000', stopPrice: 1_584, tick: '0.01' }));
  paper.mark({ 'ETH-USD': quote(1_569) });
  assert.equal(Number((await paper.order(late.id)).avg_fill_price), 1_569);
});

test('a cancelled stop is final after the delay and never fills', async () => {
  const { paper, clock, run } = setup();
  await run(marketBuy({ id: id(), symbol: 'ETH-USD', notional: 1_600 }));
  const stop = await run(stopSell({ id: id(), symbol: 'ETH-USD', qty: '1.00000000', stopPrice: 1_584, tick: '0.01' }));
  await paper.cancel(stop.id);
  assert.equal((await paper.order(stop.id)).status, 'accepted');
  await clock.sleep(300);
  assert.equal((await paper.order(stop.id)).status, 'cancelled');
  paper.mark({ 'ETH-USD': quote(1_500) });
  assert.equal((await paper.positions()).length, 1);
  assert.deepEqual(await paper.openOrders(), []);
});

test('the same order sent twice is one order, another body under its id is a conflict', async () => {
  const { paper, run } = setup();
  const order = marketBuy({ id: id(), symbol: 'ETH-USD', notional: 1_600 });
  const first = await run(order);
  assert.equal((await paper.place(order)).id, first.id);
  assert.equal((await paper.findOrder(order.client_order_id)).id, first.id);
  assert.equal(await paper.windowFills(), 1);
  await assert.rejects(paper.place({ ...order, notional: '1.00' }), (e) => e.status === 409 && e.code === 'idempotency_conflict');
});

test('an order the contract forbids is caught here too', async () => {
  const { paper } = setup();
  await assert.rejects(paper.place({ ...marketBuy({ id: id(), symbol: 'ETH-USD', notional: 10 }), asset_class: 'stock' }));
});
