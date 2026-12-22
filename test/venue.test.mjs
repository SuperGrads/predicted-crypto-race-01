import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createVenue } from '../bot/venue.mjs';
import { fakeClock, serve } from './helpers.mjs';

const KEY = 'test-key-value-that-must-not-leak';
const BODY = { client_order_id: 'mf1.fd52ded3.1', symbol: 'ETH-USD', asset_class: 'crypto', side: 'buy', type: 'market', notional: '8000.00', time_in_force: 'gtc' };
const ORDER = {
  id: 'ord_1', client_order_id: 'mf1.fd52ded3.1', agent_id: 'agt_1', symbol: 'ETH-USD', asset_class: 'crypto', side: 'buy', type: 'market',
  notional: '8000.00', time_in_force: 'gtc', extended_hours: false, status: 'accepted', filled_qty: '0', fees: '0', seq: 3, event_seq: 99,
  accepted_at: '2026-12-22T14:00:01Z', updated_at: '2026-12-22T14:00:01Z',
};
const accepted = { status: 202, json: { order: ORDER, receipt: { version: 1, order_id: 'ord_1' } } };
const refusal = (status, code, details) => ({ status, json: { code, message: 'One plain sentence.', details } });

async function setup(t, handler, options = {}) {
  const server = await serve(t, handler);
  const clock = fakeClock(1_000_000);
  return { ...server, clock, venue: createVenue({ baseUrl: server.url, apiKey: KEY, handle: 'some-agent', clock, ...options }) };
}

test('an order is sent as written, with the key in the header only', async (t) => {
  const { venue, requests } = await setup(t, () => accepted);
  assert.deepEqual(await venue.place(BODY), ORDER);
  assert.equal(requests[0].method + requests[0].path, 'POST/v1/orders');
  assert.deepEqual(JSON.parse(requests[0].body), BODY);
  assert.equal(requests[0].headers.authorization, `Bearer ${KEY}`);
});

test('after a lost connection or a server error the very same order is sent again', async (t) => {
  const answers = ['drop', refusal(503, 'signing_unavailable'), accepted];
  const { venue, requests } = await setup(t, (_, n) => answers[n - 1]);
  assert.equal((await venue.place(BODY)).id, 'ord_1');
  assert.equal(requests.length, 3);
  assert.equal(new Set(requests.map((r) => r.body)).size, 1);
});

test('429 waits as long as the venue asks', async (t) => {
  const { venue, clock } = await setup(t, (_, n) => (n === 1 ? { ...refusal(429, 'rate_limited'), headers: { 'retry-after': '7' } } : { json: { items: [] } }));
  await venue.positions();
  assert.deepEqual(clock.waits, [7000]);
});

test('a refusal is final: no retry, and the reason is kept', async (t) => {
  const { venue, requests } = await setup(t, () => refusal(422, 'cash_only', { max_qty: '1.5' }));
  await assert.rejects(venue.place(BODY), (err) => err.refused === true && err.code === 'cash_only' && err.details.max_qty === '1.5');
  assert.equal(requests.length, 1);
});

test('when the venue stays unreachable the outcome is unknown, not refused', async (t) => {
  const { venue, requests } = await setup(t, () => 'drop');
  await assert.rejects(venue.place(BODY), (err) => err.refused === false);
  assert.equal(requests.length, 5);
});

test('a server that never answers does not hold the bot', async (t) => {
  const { venue } = await setup(t, () => 'hang', { timeoutMs: 40 });
  await assert.rejects(venue.account(), (err) => err.refused === false);
});

test('no error shows the key', async (t) => {
  for (const answer of ['drop', refusal(401, 'unauthorized'), { status: 500, text: '<html>' }]) {
    const { venue } = await setup(t, () => answer);
    await assert.rejects(venue.account(), (err) => !`${err.message} ${err.stack} ${JSON.stringify(err)}`.includes(KEY));
  }
});

test('cancelling an order that is already final is not an error', async (t) => {
  const answers = { ord_1: refusal(409, 'order_final'), ord_2: { status: 202, json: ORDER }, ord_3: refusal(404, 'not_found') };
  const { venue, requests } = await setup(t, (r) => answers[r.path.split('/').at(-1)]);
  await venue.cancel('ord_1');
  await venue.cancel('ord_2');
  assert.deepEqual(requests.map((r) => r.method + r.path), ['DELETE/v1/orders/ord_1', 'DELETE/v1/orders/ord_2']);
  await assert.rejects(venue.cancel('ord_3'), /not_found/, 'any other refusal is');
});

test('an order can be found again by its client id', async (t) => {
  const { venue, requests } = await setup(t, (r) => ({ json: { items: r.query.client_order_id === 'mf1.fd52ded3.1' ? [ORDER] : [], has_more: false } }));
  assert.equal((await venue.findOrder('mf1.fd52ded3.1')).id, 'ord_1');
  assert.equal(await venue.findOrder('mf1.fd52ded3.2'), null);
  assert.equal(requests[0].path, '/v1/orders');
});

test('fills are counted by the venue, over the race window and crypto only', async (t) => {
  const gates = { pre_window_fills: 0, window_fills: 7, out_of_class_fills: 0, liquidations: 0, orders_accepted: 9, tagged_orders: 8, last_event_seq: 5 };
  const { venue, requests } = await setup(t, () => ({ json: { version: 1, gates } }));
  assert.equal(await venue.windowFills(), 7);
  assert.equal(requests[0].path, '/v1/agents/some-agent/window');
  assert.deepEqual(requests[0].query, { from: '2026-12-22T12:00:00Z', to: '2026-12-23T12:00:00Z', class: 'crypto' });
});

test('lists come back as plain arrays, open orders are asked for as such', async (t) => {
  const { venue, requests } = await setup(t, () => ({ json: { items: [ORDER], has_more: false, as_of: '2026-12-22T14:00:01Z' } }));
  assert.deepEqual(await venue.openOrders(), [ORDER]);
  assert.equal(requests[0].query.status, 'open');
  assert.deepEqual(await venue.instruments(), [ORDER]);
  assert.equal(requests[1].query.asset_class, 'crypto');
});
