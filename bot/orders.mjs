// Builds and checks order requests. Every order the bot sends is made here.
import { UNIVERSE } from './config.mjs';

const DECIMAL = /^\d+(\.\d+)?$/;
const TAG = /^mf1\.[0-9a-f]{8}\.[1-9]\d*$/;
const FIELDS = ['client_order_id', 'symbol', 'asset_class', 'side', 'type', 'qty', 'notional', 'stop_price', 'time_in_force'];

// Numbers print as 1.2e-7 below a millionth; the venue wants plain decimals.
function plain(value) {
  const text = String(value);
  const m = /^(\d+)(?:\.(\d+))?e([+-]\d+)$/.exec(text);
  if (!m) return text;
  const digits = m[1] + (m[2] ?? '');
  const point = m[1].length + Number(m[3]);
  if (point <= 0) return `0.${'0'.repeat(-point)}${digits}`;
  return point >= digits.length ? digits.padEnd(point, '0') : `${digits.slice(0, point)}.${digits.slice(point)}`;
}

// Cuts a decimal down to a multiple of the increment, in whole-number arithmetic.
export function floorTo(value, increment) {
  const text = plain(value);
  const step = plain(increment);
  if (!DECIMAL.test(text) || !DECIMAL.test(step)) throw new Error(`cannot round ${text} to ${step}`);
  const places = (step.split('.')[1] ?? '').length;
  const units = (s) => {
    const [whole, part = ''] = s.split('.');
    return BigInt(whole + part.padEnd(places, '0').slice(0, places));
  };
  const count = units(text);
  const cut = (count - (count % units(step))).toString().padStart(places + 1, '0');
  return places ? `${cut.slice(0, -places)}.${cut.slice(-places)}` : cut;
}

export function orderTag(commit8, n) {
  const tag = `mf1.${commit8}.${n}`;
  if (!TAG.test(tag)) throw new Error(`bad order tag ${tag}`);
  return tag;
}

const base = (id, symbol, side, type) => ({ client_order_id: id, symbol, asset_class: 'crypto', side, type });

export const marketBuy = ({ id, symbol, notional }) => ({
  ...base(id, symbol, 'buy', 'market'),
  notional: floorTo(notional, '0.01'),
  time_in_force: 'gtc',
});

// qty goes through untouched: a full close must repeat the venue's own digits.
export const marketSell = ({ id, symbol, qty }) => ({
  ...base(id, symbol, 'sell', 'market'),
  qty,
  time_in_force: 'gtc',
});

export const stopSell = ({ id, symbol, qty, stopPrice, tick }) => ({
  ...base(id, symbol, 'sell', 'stop'),
  qty,
  stop_price: floorTo(stopPrice, tick),
  time_in_force: 'gtc',
});

// Last look before an order leaves: contract, race rules, long-only.
export function checkOrder(order) {
  const refuse = (why) => {
    throw new Error(`order refused before sending: ${why}`);
  };
  for (const field of Object.keys(order)) if (!FIELDS.includes(field)) refuse(`unknown field ${field}`);
  if (!TAG.test(order.client_order_id)) refuse('it does not carry the race tag');
  if (order.asset_class !== 'crypto') refuse('it is not a crypto order');
  if (!UNIVERSE.includes(order.symbol)) refuse(`${order.symbol} is outside the universe`);
  if (order.time_in_force !== 'gtc') refuse('time_in_force must be gtc');
  if (!['market', 'stop'].includes(order.type)) refuse(`type ${order.type} is not used`);
  if (!['buy', 'sell'].includes(order.side)) refuse('side must be buy or sell');

  const sizes = ['qty', 'notional'].filter((field) => order[field] !== undefined);
  if (sizes.length !== 1) refuse('exactly one of qty and notional is needed');
  if (order.side === 'sell' && order.qty === undefined) refuse('a sell must name the quantity held');
  if ((order.type === 'stop') !== (order.stop_price !== undefined)) refuse('stop_price belongs to a stop order');
  if (order.type === 'stop' && order.side !== 'sell') refuse('stops only protect a holding');

  for (const field of ['qty', 'notional', 'stop_price']) {
    const value = order[field];
    if (value === undefined) continue;
    if (typeof value !== 'string' || !DECIMAL.test(value) || !/[1-9]/.test(value)) refuse(`${field} is not a positive decimal string`);
  }
}
