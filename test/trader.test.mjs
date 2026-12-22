import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PROFILES } from '../bot/config.mjs';
import { VenueError } from '../bot/venue.mjs';
import { COMMIT, PRICES, TICKS, bench as newBench, calm, memoryJournal } from './helpers.mjs';

const { leader, cautious } = PROFILES;
const MIN = 60_000;
const at = (text) => Date.parse(`2026-12-${text}:00Z`);
const bench = (options = {}) => newBench({ profile: leader, start: at('22T14:00'), ...options });
const value = (p) => Number(p.qty) * Number(p.avg_cost);

test('a leader entry: three positions built in clips, each with a full-size stop', async () => {
  const b = await bench();
  await b.trader.step();
  const held = await b.held();
  assert.deepEqual(Object.keys(held).sort(), ['ETH-USD', 'SOL-USD', 'XRP-USD']);
  for (const p of Object.values(held)) assert.ok(value(p) > 29_333 * 0.98 && value(p) < 29_334, `${p.symbol} ${value(p)}`);

  const buys = (await b.orders()).filter((o) => o.side === 'buy');
  assert.ok(buys.every((o) => Number(o.notional) <= (o.symbol === 'XRP-USD' ? 3_000 : 8_000)));

  const stops = await b.stops();
  assert.equal(stops.length, 3);
  for (const { symbol, qty, stop_price } of stops) {
    assert.equal(qty, held[symbol].qty);
    const below = PRICES[symbol] * 0.97 - Number(stop_price); // 3% under cost, at most one tick lower
    assert.ok(below > -1e-9 && below < Number(TICKS[symbol]) * 1.01, `${symbol} ${stop_price}`);
  }
});

test('every order carries the race tag, numbered 1, 2, 3 and so on', async () => {
  const b = await bench();
  await b.trader.step();
  const orders = await b.orders();
  assert.ok(orders.every((o) => o.client_order_id.startsWith(`mf1.${COMMIT}.`)));
  assert.deepEqual((await b.numbers()).sort((x, y) => x - y), Array.from({ length: orders.length }, (_, i) => i + 1));
});

test('taking profit cancels the stop first, then sells the exact holding', async () => {
  const inTheWay = []; // stops still open for a coin at the moment it is sold
  const b = await bench({
    wrap: {
      place: (paper) => async (body) => {
        if (body.side === 'sell' && body.type === 'market') inTheWay.push(...(await paper.openOrders()).filter((o) => o.symbol === body.symbol));
        return paper.place(body);
      },
    },
  });
  await b.trader.step();
  const before = (await b.held())['ETH-USD'];
  b.price({ 'ETH-USD': 1_640 }); // over the target
  await b.trader.step();
  assert.equal((await b.held())['ETH-USD'], undefined);
  const eth = (await b.orders()).filter((o) => o.symbol === 'ETH-USD' && o.side === 'sell');
  assert.deepEqual(eth.map((o) => [o.type, o.status, o.qty]), [['stop', 'cancelled', before.qty], ['market', 'filled', before.qty]]);
  assert.deepEqual(inTheWay, []);
  assert.equal((await b.stops()).length, 2, 'the other two stay protected');
  assert.ok(!b.journal.events.some((e) => e.reason === 'cash_only'));
});

test('a quantity of zero is not a holding', async () => {
  const sold = { symbol: 'BTC-USD', asset_class: 'crypto', qty: '0', avg_cost: '45000', mark_price: '45000', opened_at: '2026-12-22T13:00:00Z' };
  const b = await bench({ wrap: { positions: (paper) => async () => [...(await paper.positions()), sold] } });
  await b.trader.step();
  b.shape = calm;
  await b.wait(10_000);
  assert.deepEqual(Object.keys(b.trader.state().engine.open).sort(), ['ETH-USD', 'SOL-USD', 'XRP-USD']);
  assert.deepEqual(b.journal.events.filter((e) => e.type === 'problem'), []);
});

test('a stop that fires at the venue is accepted as it is', async () => {
  const b = await bench();
  await b.trader.step();
  const sent = (await b.orders()).length;
  b.price({ 'SOL-USD': 48 });
  b.shape = calm;
  await b.wait(20_000);
  assert.deepEqual(Object.keys(await b.held()).sort(), ['ETH-USD', 'XRP-USD']);
  assert.equal((await b.orders()).length, sent, 'nothing more to do');
});

test('what a partly filled stop leaves over is sold by the bot', async () => {
  const b = await bench({ depth: { 'ETH-USD': 5_000 } });
  await b.trader.step();
  assert.ok(value((await b.held())['ETH-USD']) > 28_700, 'partial fills are ordered again until the size is reached');
  b.price({ 'ETH-USD': 1_550 });
  assert.ok(value((await b.held())['ETH-USD']) > 20_000, 'the stop sold only 5,000 dollars');
  await b.trader.step();
  assert.equal((await b.held())['ETH-USD'], undefined);
  assert.equal((await b.stops()).filter((o) => o.symbol === 'ETH-USD').length, 0);
});

test('volume_cap: wait, halve the clip, go on', async () => {
  const asked = [];
  let refusals = 2;
  const b = await bench({
    wrap: {
      place: (paper) => async (body) => {
        if (body.symbol !== 'SOL-USD' || body.type !== 'market') return paper.place(body);
        asked.push(Number(body.notional));
        const order = await paper.place(body);
        if (refusals === 0) return order;
        refusals -= 1;
        await paper.cancel(order.id);
        return { ...order, status: 'rejected', reason: 'volume_cap' };
      },
    },
  });
  await b.trader.step();
  assert.deepEqual(asked.slice(0, 4), [8_000, 4_000, 2_000, 2_000]);
  assert.ok(b.clock.waits.filter((ms) => ms >= 2_000).length >= 2);
  assert.ok(value((await b.held())['SOL-USD']) > 28_700);
});

test('buying stops when the price runs away', async () => {
  let first = true;
  const b = await bench({
    wrap: {
      place: (paper, self) => async (body) => {
        const order = await paper.place(body);
        if (body.symbol === 'ETH-USD' && first) {
          first = false;
          await self.clock.sleep(300);
          self.price({ 'ETH-USD': 1_606 }); // +0.375%
        }
        return order;
      },
    },
  });
  await b.trader.step();
  const eth = (await b.held())['ETH-USD'];
  assert.ok(value(eth) < 16_100, `bought ${value(eth)}`);
  assert.equal((await b.stops()).find((o) => o.symbol === 'ETH-USD').qty, eth.qty, 'what was bought is protected');
});

test('buying stops when the price falls to the stop level', async () => {
  let first = true;
  const b = await bench({
    wrap: {
      place: (paper, self) => async (body) => {
        const order = await paper.place(body);
        if (body.symbol === 'ETH-USD' && first) {
          first = false;
          await self.clock.sleep(300);
          self.price({ 'ETH-USD': 1_490 }); // 3% below the average of the first two clips
        }
        return order;
      },
    },
  });
  await b.trader.step();
  const bought = value((await b.held())['ETH-USD']);
  assert.ok(bought > 15_900 && bought < 16_100, `$${bought}`);
});

test('every request is in the journal before it leaves', async () => {
  const missing = [];
  const b = await bench({
    wrap: {
      place: (paper, self) => async (body) => {
        const { n, pending } = self.journal.load();
        const id = body.client_order_id;
        if (JSON.stringify(pending[id]) !== JSON.stringify(body) || n < Number(id.split('.')[2])) missing.push(id);
        return paper.place(body);
      },
    },
  });
  await b.trader.step();
  b.price({ 'ETH-USD': 1_640 }); // over the target
  await b.trader.step();
  assert.ok((await b.orders()).length > 20);
  assert.deepEqual(missing, []);
});

test('exits follow the live price, and the mark of the venue only when there is none', async () => {
  let old = {};
  const wrap = { positions: (paper) => async () => (await paper.positions()).map((p) => ({ ...p, mark_price: old[p.symbol] ?? p.mark_price })) };
  const falling = async (usable) => {
    old = {};
    const b = await bench({ wrap });
    await b.trader.step();
    for (const stop of await b.stops()) await b.paper.cancel(stop.id); // leave it to the bot
    await b.clock.sleep(300);
    old = { 'ETH-USD': '1600', 'SOL-USD': '48' };
    b.price({ 'ETH-USD': 1_550 });
    b.book['ETH-USD'].usable = usable;
    b.book['SOL-USD'].usable = usable;
    await b.trader.step();
    return Object.keys(await b.held()).sort();
  };
  assert.deepEqual(await falling(true), ['SOL-USD', 'XRP-USD'], 'the live price says ETH fell and SOL did not');
  assert.deepEqual(await falling(false), ['ETH-USD', 'XRP-USD'], 'without it, the mark says the opposite');
});

test('a close that cannot finish leaves a stop at the venue meanwhile', async () => {
  let refuse = false;
  const b = await bench({
    wrap: {
      place: (paper) => async (body) =>
        refuse && body.side === 'sell' && body.type === 'market' ? { ...body, id: 'x', status: 'rejected', reason: 'volume_cap', filled_qty: '0' } : paper.place(body),
    },
  });
  await b.trader.step();
  refuse = true;
  b.price({ 'ETH-USD': 1_640 }); // over the target
  await b.trader.step();
  assert.equal((await b.stops()).filter((o) => o.symbol === 'ETH-USD').length, 1);
  refuse = false;
  await b.wait(5_000);
  assert.equal((await b.held())['ETH-USD'], undefined);
  assert.equal((await b.stops()).filter((o) => o.symbol === 'ETH-USD').length, 0);
});

test('after a crash between sending and the answer, nothing is bought twice', async () => {
  let crashed = false;
  const b = await bench({
    wrap: {
      place: (paper) => async (body) => {
        const order = await paper.place(body);
        if (body.symbol !== 'ETH-USD' || crashed) return order;
        crashed = true;
        throw new Error('the process died here');
      },
    },
  });
  await b.trader.step();
  assert.equal(Object.keys(b.journal.load().pending).length, 1);
  await b.boot(); // a new process with the same journal
  b.shape = calm;
  await b.trader.step();
  assert.deepEqual(b.journal.load().pending, {});
  const held = await b.held();
  assert.ok(Math.abs(value(held['ETH-USD']) - 8_000) < 1, 'the one clip that reached the venue');
  assert.equal((await b.stops()).find((o) => o.symbol === 'ETH-USD').qty, held['ETH-USD'].qty);
  const numbers = await b.numbers();
  assert.equal(new Set(numbers).size, numbers.length);
});

test('a lost answer is looked up instead of being guessed', async () => {
  let lost = 0;
  const b = await bench({
    wrap: {
      place: (paper) => async (body) => {
        const order = await paper.place(body);
        if (body.symbol === 'XRP-USD' && lost++ === 0) throw new VenueError('POST /v1/orders: TimeoutError');
        return order;
      },
    },
  });
  await b.trader.step();
  assert.equal(Object.keys(await b.held()).length, 3, 'the other coins are not held up');
  assert.equal((await b.stops()).length, 3, 'and everything that is held has its stop');
  await b.wait(5_000);
  assert.deepEqual(b.journal.load().pending, {});
  assert.ok(b.journal.events.some((e) => e.type === 'problem' && /TimeoutError/.test(e.message)));
});

test('a stop that outlives its holding is taken away: beside other holdings, when flat, after a restart', async () => {
  const others = ['ETH-USD', 'SOL-USD'];
  for (const { soldBefore, restart } of [{ soldBefore: [] }, { soldBefore: others }, { soldBefore: others, restart: true }]) {
    let lost = false;
    let looks = 0; // at the open orders
    const wrap = {
      place: (paper) => async (body) => {
        const order = await paper.place(body);
        if (lost || body.symbol !== 'XRP-USD' || body.side !== 'sell' || body.type !== 'market') return order;
        lost = true;
        throw new VenueError('POST /v1/orders: TimeoutError');
      },
      openOrders: (paper) => async () => {
        looks += 1;
        return paper.openOrders();
      },
    };
    const b = await bench({ wrap });
    const rise = (coins) => b.price(Object.fromEntries(coins.map((s) => [s, PRICES[s] * 1.021])));
    await b.trader.step();
    rise(soldBefore);
    await b.wait(10_000);
    rise(['XRP-USD']);
    await b.trader.step(); // the sale goes through a moment later, so XRP still looks held and gets a new stop
    assert.equal((await b.stops()).length, 3 - soldBefore.length, 'the case this test is about');
    if (restart) await b.boot();
    await b.wait(10_000);
    const held = Object.keys(await b.held()).sort();
    assert.equal(held.length, 2 - soldBefore.length);
    assert.deepEqual((await b.stops()).map((s) => s.symbol).sort(), held);
    looks = 0;
    await b.wait(30_000);
    assert.equal(looks > 0, held.length > 0, 'with nothing held and no stop left there is nothing to look for');
  }
});

test('a stop that cannot be cancelled does not keep the other coins from getting theirs', async () => {
  const coins = ['ETH-USD', 'SOL-USD', 'XRP-USD'];
  const order = (symbol, rest) => ({ client_order_id: 'mf1.00000000.1', symbol, asset_class: 'crypto', type: 'market', time_in_force: 'gtc', ...rest });
  for (const symbol of coins) {
    for (const change of ['sold', 'grown']) {
      let stuck = null;
      const cancel = (paper) => async (id) => {
        if (id === stuck) throw new VenueError('DELETE /v1/orders: 500');
        return paper.cancel(id);
      };
      const b = await bench({ wrap: { cancel } });
      await b.trader.step();
      b.shape = calm;
      // behind the bot's back this holding is sold or grows, and the other two lose their stops
      for (const stop of await b.stops()) {
        if (stop.symbol === symbol) stuck = stop.id;
        else await b.paper.cancel(stop.id);
      }
      const { qty } = (await b.held())[symbol];
      await b.paper.place(order(symbol, change === 'sold' ? { side: 'sell', qty } : { side: 'buy', notional: '1600.00' }));
      await b.wait(40_000);
      assert.equal(Object.keys(await b.held()).length, change === 'sold' ? 2 : 3);
      assert.deepEqual((await b.stops()).map((s) => s.symbol).sort(), coins, `${symbol} is ${change} and its stop is stuck`);
    }
  }
});

test('with the journal gone, numbering goes on and the positions are kept', async () => {
  const b = await bench();
  await b.trader.step();
  const [held, sent] = [await b.held(), (await b.orders()).length];
  b.journal = memoryJournal();
  b.shape = calm;
  await b.boot();
  await b.wait(10_000);
  assert.deepEqual(await b.held(), held);
  assert.equal((await b.orders()).length, sent, 'the stops at the venue are recognised, not doubled');
  b.price({ 'ETH-USD': 1_640 }); // over the target
  await b.trader.step();
  assert.deepEqual((await b.numbers()).at(-1), sent + 1);
});

test('a missing stop is put back, but a refused one is not hammered', async () => {
  const b = await bench();
  await b.trader.step();
  b.shape = calm;
  const [stop] = await b.stops();
  await b.paper.cancel(stop.id);
  await b.wait(40_000);
  assert.equal((await b.stops()).length, 3);

  let tries = 0;
  const refusing = await bench({
    wrap: {
      place: (paper) => async (body) => {
        if (body.type !== 'stop' || body.symbol !== 'ETH-USD') return paper.place(body);
        tries += 1;
        throw new VenueError('POST /v1/orders: 422', { refused: true, status: 422, code: 'invalid_request' });
      },
    },
  });
  await refusing.trader.step();
  refusing.shape = calm;
  await refusing.wait(90_000);
  assert.ok(tries >= 2 && tries <= 5, `${tries} tries in 90 seconds`);
});

test('a stop that no longer matches the holding is replaced at once', async () => {
  const b = await bench();
  await b.trader.step();
  b.shape = calm;
  // the holding grows behind the bot's back, as when a lost order fills late
  await b.paper.place({ client_order_id: 'mf1.00000000.1', symbol: 'ETH-USD', asset_class: 'crypto', side: 'buy', type: 'market', notional: '1600.00', time_in_force: 'gtc' });
  await b.wait(5_000);
  const eth = (await b.stops()).filter((o) => o.symbol === 'ETH-USD');
  assert.deepEqual(eth.map((o) => o.qty), [(await b.held())['ETH-USD'].qty]);
});

test('an order that never ends does not hold up the exits of the others', async () => {
  let stuck = null;
  const hang = (order) => (order && order.id === stuck ? { ...order, status: 'accepted', filled_qty: '0' } : order);
  const b = await bench({
    wrap: {
      place: (paper) => async (body) => {
        const order = await paper.place(body);
        if (body.symbol === 'SOL-USD' && !stuck) stuck = order.id;
        return order;
      },
      order: (paper) => async (id) => hang(await paper.order(id)),
      findOrder: (paper) => async (id) => hang(await paper.findOrder(id)),
    },
  });
  await b.trader.step();
  b.shape = calm;
  b.price({ 'ETH-USD': 1_640 }); // over the target
  const before = b.clock.now();
  await b.trader.step();
  assert.equal((await b.held())['ETH-USD'], undefined);
  assert.ok(b.clock.now() - before < 10_000, 'without waiting for the stuck one');
  assert.equal(Object.keys(b.journal.load().pending).length, 1, 'which is still on the list');
});

test('orders that are not the bot\'s own, such as the bind order, are never cancelled', async () => {
  const bind = { id: 'ord_bind', client_order_id: 'mf1:abcdefgh', symbol: 'ETH-USD', type: 'limit', side: 'buy', qty: '0.0001', limit_price: '1', status: 'accepted' };
  const cancelled = [];
  const b = await bench({
    wrap: {
      openOrders: (paper) => async () => [...(await paper.openOrders()), bind],
      cancel: (paper) => async (id) => {
        cancelled.push(id);
        return paper.cancel(id);
      },
    },
  });
  await b.trader.step();
  b.price({ 'ETH-USD': 1_640 }); // over the target
  await b.trader.step();
  assert.equal(cancelled.length, 1);
  assert.ok(!cancelled.includes('ord_bind'));
});

test('the split guard sells everything and stays out until the next split', async () => {
  const b = await bench({ profile: cautious });
  await b.trader.step();
  assert.equal(Object.keys(await b.held()).length, 3);
  // the split began 1.5% higher, and a restart has to remember that
  const saved = b.journal.load();
  saved.engine.splitEquity = 101_500;
  b.journal.save(saved);
  await b.boot();
  await b.trader.step();
  assert.deepEqual(await b.held(), {});
  assert.deepEqual(await b.stops(), []);
  const sent = (await b.orders()).length;
  await b.wait(60 * MIN);
  assert.equal((await b.orders()).length, sent);
});

test('with both price sources down nothing is opened and holdings still leave on time', async () => {
  const b = await bench({ profile: cautious }); // it leaves after 90 minutes
  await b.trader.step();
  b.shape = null;
  b.blocked = null;
  for (const symbol of Object.keys(b.book)) b.book[symbol] = { ...b.book[symbol], usable: false };
  const sent = (await b.orders()).filter((o) => o.side === 'buy').length;
  await b.wait(91 * MIN);
  assert.deepEqual(await b.held(), {});
  assert.equal((await b.orders()).filter((o) => o.side === 'buy').length, sent);
});

test('the fill floor brings the count to 12 in small tagged orders and ends flat', async () => {
  const b = await bench({ start: at('23T08:58') });
  b.shape = calm;
  await b.wait(40 * MIN);
  assert.equal(await b.paper.windowFills(), 12);
  assert.deepEqual(await b.held(), {});
  assert.ok((await b.orders()).filter((o) => o.side === 'buy').every((o) => o.notional === '20.00'));
  assert.ok(Number((await b.paper.account()).equity) > 99_999.7);
});

test('if the venue cannot count the fills, the bot counts its own', async () => {
  const b = await bench({
    start: at('23T08:58'),
    wrap: {
      windowFills: () => async () => {
        throw new VenueError('GET window: 500');
      },
    },
  });
  b.shape = calm;
  await b.wait(40 * MIN);
  assert.equal(await b.paper.windowFills(), 12);
});

test('the fill count is not asked for before it matters', async () => {
  let asked = 0;
  const b = await bench({ wrap: { windowFills: (paper) => async () => ((asked += 1), paper.windowFills()) } });
  b.shape = calm;
  await b.wait(5 * MIN);
  assert.equal(asked, 0);
});
