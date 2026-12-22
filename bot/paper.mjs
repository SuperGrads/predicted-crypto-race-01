// A paper copy of the venue for dry runs and replays: the same calls and answers as venue.mjs, but
// nothing leaves this process. mark() feeds it prices.
import { checkOrder } from './orders.mjs';
import { VenueError } from './venue.mjs';

const UNIT = 1e8; // quantities are whole numbers of 0.00000001
const FEE = 0.001;
const DELAY = 250;
const TICKS = { 'BTC-USD': '0.1', 'ETH-USD': '0.01', 'SOL-USD': '0.01', 'XRP-USD': '0.00001', 'BNB-USD': '0.01' };

// Dollars that one market order can fill. An assumption, on the low side of what public orders got.
export const DEPTH = { 'BTC-USD': 15_000, 'ETH-USD': 15_000, 'SOL-USD': 15_000, 'XRP-USD': 5_000, 'BNB-USD': 5_000 };

const decimal = (units) => (units / UNIT).toFixed(8);
const iso = (ms) => new Date(ms).toISOString();

// slip: extra cost per side. depth: like DEPTH, a coin that is not in it fills any size.
export function createPaper({ clock, equity = 100_000, slip = 0.0001, depth = {} }) {
  const last = {}; // symbol -> { bid, ask }
  const holdings = {}; // symbol -> { units, cost, opened }
  const orders = new Map(); // id -> order as the venue shows it
  const working = new Map(); // id -> { due, cancelAt }, open orders only
  const requests = new Map(); // client_order_id -> { id, text }
  let cash = equity;
  let fees = 0;
  let fills = 0;

  const isOpen = (order) => order.status === 'accepted';
  const refuse = (status, code, details = null) => {
    throw new VenueError(`paper venue: ${status} ${code}`, { refused: true, status, code, details });
  };

  function finish(order, status, reason) {
    Object.assign(order, { status, ...(reason && { reason }), updated_at: iso(clock.now()) });
  }

  function fill(order, wanted, price) {
    const held = holdings[order.symbol] ?? { units: 0, cost: 0, opened: iso(clock.now()) };
    if (order.side === 'sell' && wanted > held.units) return finish(order, 'rejected', 'cash_only');
    const units = Math.min(wanted, Math.floor(((depth[order.symbol] ?? Infinity) / price) * UNIT));
    const value = (units / UNIT) * price;
    if (order.side === 'buy') {
      held.cost = (held.cost * held.units + price * units) / (held.units + units);
      held.units += units;
      cash -= value * (1 + FEE);
    } else {
      held.units -= units;
      cash += value * (1 - FEE);
    }
    if (held.units) holdings[order.symbol] = held;
    else delete holdings[order.symbol];
    fees += value * FEE;
    fills += 1;
    Object.assign(order, { filled_qty: decimal(units), avg_fill_price: String(price), fees: String(value * FEE) });
    if (units === wanted) finish(order, 'filled');
    else finish(order, 'cancelled', 'market_window_over');
  }

  const unitsOf = (order, price) => (order.qty ? Math.round(Number(order.qty) * UNIT) : Math.floor((Number(order.notional) / price) * UNIT));

  // Whatever became due since the last call.
  function advance() {
    for (const [id, { due, cancelAt }] of working) {
      const order = orders.get(id);
      if (!isOpen(order)) working.delete(id);
      else if (cancelAt <= clock.now()) finish(order, 'cancelled', 'cancel_requested');
      else if (order.type === 'market' && due <= clock.now()) {
        const quote = last[order.symbol];
        if (!quote) finish(order, 'rejected', 'no_quote');
        else {
          const price = order.side === 'buy' ? quote.ask * (1 + slip) : quote.bid * (1 - slip);
          fill(order, unitsOf(order, price), price);
        }
      }
    }
  }

  // New prices. Between two of them the price is taken to have moved without a gap, so a stop that
  // was crossed fills at its own price, and one that came too late fills at the bid.
  function mark(quotes) {
    advance();
    for (const [symbol, { bid, ask }] of Object.entries(quotes)) {
      if (!(bid > 0)) continue;
      const before = last[symbol];
      last[symbol] = { bid, ask };
      for (const id of working.keys()) {
        const order = orders.get(id);
        if (order.symbol !== symbol || order.type !== 'stop' || !isOpen(order)) continue;
        const trigger = Number(order.stop_price);
        if (bid <= trigger) fill(order, unitsOf(order), (before.bid > trigger ? trigger : bid) * (1 - slip));
      }
    }
  }

  function find(id) {
    advance();
    const order = orders.get(id);
    if (!order) refuse(404, 'not_found');
    return order;
  }

  const worth = () => Object.entries(holdings).reduce((sum, [symbol, { units }]) => sum + (units / UNIT) * last[symbol].bid, 0);
  const list = (keep = () => true) => [...orders.values()].filter(keep).reverse().map((order) => ({ ...order }));

  return {
    mark,

    async account() {
      advance();
      return {
        currency: 'USD',
        starting_cash: String(equity),
        cash: String(cash),
        equity: String(cash + worth()),
        buying_power: String(cash),
        long_market_value: String(worth()),
        fees_total: String(fees),
      };
    },

    async positions() {
      advance();
      return Object.entries(holdings).map(([symbol, { units, cost, opened }]) => ({
        symbol,
        asset_class: 'crypto',
        qty: decimal(units),
        avg_cost: String(cost),
        mark_price: String(last[symbol].bid),
        opened_at: opened,
      }));
    },

    async instruments() {
      return Object.entries(TICKS).map(([symbol, tick]) => ({
        symbol,
        asset_class: 'crypto',
        name: symbol,
        status: 'active',
        tradable: true,
        multiplier: '1',
        price_increment: tick,
        qty_increment: '0.00000001',
        min_qty: '0',
      }));
    },

    async place(body) {
      checkOrder(body);
      advance();
      const text = JSON.stringify(body);
      const known = requests.get(body.client_order_id);
      if (known && known.text !== text) refuse(409, 'idempotency_conflict');
      if (known) return { ...orders.get(known.id) };
      if (body.side === 'sell') {
        const held = holdings[body.symbol]?.units ?? 0;
        if (unitsOf(body) > held) refuse(422, 'cash_only', { max_qty: decimal(held) });
      } else if (Number(body.notional) * (1 + FEE) > cash) refuse(422, 'insufficient_buying_power');
      const now = clock.now();
      const id = `paper_${orders.size + 1}`;
      const order = { ...body, id, extended_hours: false, status: 'accepted', filled_qty: '0', fees: '0', accepted_at: iso(now), updated_at: iso(now) };
      orders.set(id, order);
      requests.set(body.client_order_id, { id, text });
      working.set(id, { due: now + DELAY, cancelAt: Infinity });
      return { ...order };
    },

    async cancel(id) {
      const order = find(id);
      if (!isOpen(order)) return;
      order.cancel_requested = true;
      working.get(id).cancelAt = clock.now() + DELAY;
    },

    order: async (id) => ({ ...find(id) }),
    async findOrder(clientOrderId) {
      const known = requests.get(clientOrderId);
      return known ? { ...find(known.id) } : null;
    },
    async openOrders() {
      advance();
      return list(isOpen);
    },
    async recentOrders() {
      advance();
      return list();
    },
    async windowFills() {
      advance();
      return fills;
    },
  };
}
