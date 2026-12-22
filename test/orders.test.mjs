import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkOrder, floorTo, marketBuy, marketSell, orderTag, stopSell } from '../bot/orders.mjs';

test('floorTo cuts to the increment and never rounds up', () => {
  assert.equal(floorTo('0.165771139', '0.00000001'), '0.16577113');
  assert.equal(floorTo(57.3199, '0.01'), '57.31');
  assert.equal(floorTo('45243.19', '0.1'), '45243.1');
  assert.equal(floorTo('7', '1'), '7');
});

test('floorTo keeps exact multiples that floating point would lose', () => {
  // 0.29 * 100 is 28.999999999999996 in floating point
  assert.equal(floorTo('0.29', '0.01'), '0.29');
  assert.equal(floorTo(0.29, '0.01'), '0.29');
  assert.equal(floorTo('1.005', '0.001'), '1.005');
});

test('floorTo reads very small numbers that print in exponent form', () => {
  assert.equal(floorTo(0.00000012, '0.00000001'), '0.00000012');
});

test('orderTag follows mf1.<commit8>.<n>', () => {
  assert.equal(orderTag('fd52ded3', 7), 'mf1.fd52ded3.7');
  for (const [commit, n] of [['FD52DED3', 1], ['fd52ded', 1], ['fd52ded3', 0], ['fd52ded3', 1.5], ['fd52ded3', undefined]]) {
    assert.throws(() => orderTag(commit, n));
  }
});

test('a market buy is sized in dollars, cut to cents', () => {
  assert.deepEqual(marketBuy({ id: 'mf1.fd52ded3.1', symbol: 'ETH-USD', notional: 7999.999 }), {
    client_order_id: 'mf1.fd52ded3.1',
    symbol: 'ETH-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'market',
    notional: '7999.99',
    time_in_force: 'gtc',
  });
});

test('a market sell passes the quantity through digit for digit', () => {
  const order = marketSell({ id: 'mf1.fd52ded3.2', symbol: 'SOL-USD', qty: '130.86721340' });
  assert.equal(order.qty, '130.86721340');
  assert.equal(order.side, 'sell');
  assert.equal(order.notional, undefined);
});

test('a stop sell puts the trigger on the price grid, below the asked level', () => {
  const order = stopSell({ id: 'mf1.fd52ded3.3', symbol: 'XRP-USD', qty: '40000.5', stopPrice: 0.7325399, tick: '0.00001' });
  assert.equal(order.type, 'stop');
  assert.equal(order.stop_price, '0.73253');
  assert.equal(order.side, 'sell');
});

test('checkOrder accepts what the builders make', () => {
  checkOrder(marketBuy({ id: 'mf1.fd52ded3.1', symbol: 'BTC-USD', notional: 20 }));
  checkOrder(marketSell({ id: 'mf1.fd52ded3.2', symbol: 'BTC-USD', qty: '0.0004' }));
  checkOrder(stopSell({ id: 'mf1.fd52ded3.3', symbol: 'BTC-USD', qty: '0.0004', stopPrice: 44000, tick: '0.1' }));
});

test('checkOrder refuses anything the venue or the race rules would punish', () => {
  const good = marketBuy({ id: 'mf1.fd52ded3.1', symbol: 'BTC-USD', notional: 20 });
  const bad = {
    'other asset class': { ...good, asset_class: 'stock' },
    'symbol outside the universe': { ...good, symbol: 'AAPL' },
    'untagged order': { ...good, client_order_id: 'hello-1' },
    'both qty and notional': { ...good, qty: '1' },
    'neither qty nor notional': (({ notional, ...rest }) => rest)(good),
    'number instead of a decimal string': { ...good, notional: 20 },
    'exponent notation': { ...good, notional: '2e1' },
    'zero size': { ...good, notional: '0.00' },
    'field the contract does not name': { ...good, comment: 'x' },
    'day order': { ...good, time_in_force: 'day' },
    'stop without a price': { ...marketSell({ id: 'mf1.fd52ded3.2', symbol: 'BTC-USD', qty: '1' }), type: 'stop' },
    'short sale by notional': { ...good, side: 'sell' },
  };
  for (const [name, order] of Object.entries(bad)) assert.throws(() => checkOrder(order), undefined, name);
});
