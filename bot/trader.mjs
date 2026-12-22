// Carries out the engine's decisions: order numbers, clips, venue stops, and picking up after a crash.
import { RACE } from './config.mjs';
import { decide, newState } from './engine.mjs';
import { checkOrder, floorTo, marketBuy, marketSell, orderTag, stopSell } from './orders.mjs';

const MINUTE = 60_000;
const FINAL = ['filled', 'cancelled', 'rejected', 'expired'];
const MINE = /^mf1\.([0-9a-f]{8})\.(\d+)$/;

const CLIP = { 'BTC-USD': 8_000, 'ETH-USD': 8_000, 'SOL-USD': 8_000, 'XRP-USD': 3_000 };
const SMALLEST = 10; // dollars, twice what the venue is known to fill
const SHORT_OF = 0.02; // a buy within 2% of its size is complete
const CHASE = 0.003; // how far above the decision price buying goes on
const WORK_TIME = 45_000; // then look at the market again before going on
const RETRY = 2_000;
const MAX_REFUSALS = 8;
const POLL = 400;
const STOP_RETRY = 30_000;
const COUNT_FROM = RACE.end - 185 * MINUTE; // the fill count matters from here on

/*
 venue, feed, clock, journal: see venue.mjs, feeds.mjs and journal.mjs.
 ticks: { symbol: price increment }
*/
export function createTrader({ venue, feed, clock, profile, commit8, journal, ticks }) {
  let state = null; // { n, fills, pending, engine }, all that a restart needs
  let counted = { at: 0, fills: null };
  const stopTried = {}; // symbol -> { qty, at } of the last stop sent, for the pause between tries
  let stopsOut = true; // stops may be waiting at the venue, from this run or an earlier one
  const save = () => journal.save(state);

  async function start() {
    state = journal.load() ?? { n: 0, fills: 0, pending: {}, engine: null };
    // The venue knows every number that was used, even if the journal is gone.
    for (const order of await venue.recentOrders()) {
      const [, commit, n] = MINE.exec(order.client_order_id) ?? [];
      if (commit === commit8) state.n = Math.max(state.n, Number(n));
    }
    save();
  }

  function nextTag() {
    state.n += 1;
    return orderTag(commit8, state.n);
  }

  // Waits for a market order or a cancelled stop to reach its end.
  async function untilFinal(order) {
    const began = clock.now();
    let cancelled = false;
    while (!FINAL.includes(order.status)) {
      if (clock.now() - began > 20_000) throw new Error(`order ${order.client_order_id} does not end`);
      if (clock.now() - began > 10_000 && !cancelled) {
        cancelled = true;
        await venue.cancel(order.id);
      }
      await clock.sleep(POLL);
      order = await venue.order(order.id);
    }
    return order;
  }

  function settle(id, order) {
    delete state.pending[id];
    if (Number(order?.filled_qty) > 0) state.fills += 1;
    save();
  }

  // The request is on disk before it leaves. If no clear answer comes back it stays there, and
  // settlePending() asks the venue what became of it.
  async function send(request) {
    checkOrder(request);
    const id = request.client_order_id;
    state.pending[id] = request;
    save();
    journal.event('order', { request });
    let order;
    try {
      order = await venue.place(request);
      if (request.type === 'market') order = await untilFinal(order);
    } catch (err) {
      if (!err.refused) throw err;
      order = { status: 'rejected', reason: err.code, filled_qty: '0' };
    }
    settle(id, order);
    const { status, reason, filled_qty, avg_fill_price } = order;
    journal.event('result', { id, status, reason, filled_qty, avg_fill_price });
    return order;
  }

  // One look per order and no waiting: one that is still open is cancelled and looked at next time.
  async function settlePending() {
    for (const id of Object.keys(state.pending)) {
      const order = await venue.findOrder(id);
      if (order?.type === 'market' && !FINAL.includes(order.status)) {
        await venue.cancel(order.id);
        continue;
      }
      settle(id, order);
      journal.event('settled', { id, status: order?.status ?? 'never arrived' });
    }
  }

  async function buy({ symbol, usd }, quote) {
    const until = clock.now() + WORK_TIME;
    let clip = CLIP[symbol];
    let refusals = 0;
    let paid = 0;
    let qty = 0;
    while (usd - paid > usd * SHORT_OF && clock.now() < until && refusals < MAX_REFUSALS) {
      const order = await send(marketBuy({ id: nextTag(), symbol, notional: Math.min(clip, usd - paid) }));
      const got = Number(order.filled_qty);
      if (got > 0) {
        const price = Number(order.avg_fill_price);
        paid += got * price;
        qty += got;
        const average = paid / qty;
        if (price > quote.ask * (1 + CHASE) || price <= average * (1 - profile.stopLoss)) break;
        continue;
      }
      refusals += 1;
      if (order.reason === 'volume_cap') clip = Math.max(clip / 2, SMALLEST);
      await clock.sleep(RETRY);
    }
  }

  const holdings = async () => (await venue.positions()).filter((p) => Number(p.qty) > 0);
  const ownStops = async () => (await venue.openOrders()).filter((o) => o.type === 'stop' && MINE.test(o.client_order_id));

  async function cancelStop(stop) {
    await venue.cancel(stop.id);
    await untilFinal(await venue.order(stop.id));
    delete stopTried[stop.symbol]; // the pause is for stops the venue ended, not for this one
  }

  // The size always comes from the venue, read again before every order, so it cannot oversell.
  async function close({ symbol }) {
    for (const stop of await ownStops()) if (stop.symbol === symbol) await cancelStop(stop);
    const until = clock.now() + WORK_TIME;
    let clip = Infinity;
    let refusals = 0;
    while (clock.now() < until && refusals < MAX_REFUSALS) {
      const held = (await holdings()).find((p) => p.symbol === symbol);
      if (!held) return;
      const price = Number(held.mark_price ?? held.avg_cost);
      const worth = Number(held.qty) * price;
      const qty = worth <= clip ? held.qty : floorTo(clip / price, '0.00000001');
      const order = await send(marketSell({ id: nextTag(), symbol, qty }));
      if (Number(order.filled_qty) > 0) continue;
      refusals += 1;
      if (order.reason === 'volume_cap') clip = Math.max(Math.min(clip, worth) / 2, SMALLEST);
      await clock.sleep(RETRY);
    }
  }

  // One venue stop per holding, for exactly what is held. A holding whose close did not finish gets
  // one too, close() takes it away again before it sells.
  async function placeStop({ symbol, qty, avg_cost }, placed) {
    const own = state.engine.open[symbol];
    if (!own || own.floor) return;
    const good = placed.find((stop) => Number(stop.qty) === Number(qty));
    const tried = stopTried[symbol];
    if (!good && tried?.qty === qty && clock.now() - tried.at < STOP_RETRY) return;
    for (const stop of placed) if (stop !== good) await cancelStop(stop);
    if (good) return;
    stopTried[symbol] = { qty, at: clock.now() };
    stopsOut = true;
    await send(stopSell({ id: nextTag(), symbol, qty, stopPrice: Number(avg_cost) * (1 - profile.stopLoss), tick: ticks[symbol] }));
  }

  // A stop without a holding goes: a sale whose answer was lost can still be filled after its coin
  // got a new stop. Every coin is a job of its own, so trouble with one leaves the others protected.
  async function protect() {
    const [positions, stops] = await Promise.all([holdings(), ownStops()]);
    stopsOut = stops.length > 0;
    const leftOver = stops.filter((stop) => !positions.some((p) => p.symbol === stop.symbol));
    await attempt([...positions.map((p) => placeStop(p, stops.filter((stop) => stop.symbol === p.symbol))), ...leftOver.map(cancelStop)]);
  }

  // The official count, or this bot's own if the venue cannot tell. null while it does not matter.
  async function fillCount(now) {
    if (now < COUNT_FROM) return null;
    if (now - counted.at >= MINUTE) counted = { at: now, fills: await venue.windowFills().catch(() => null) };
    return counted.fills ?? state.fills;
  }

  async function look() {
    const [account, positions, quotes, market] = await Promise.all([venue.account(), holdings(), feed.quotes(), feed.market()]);
    const now = clock.now();
    const view = { now, equity: Number(account.equity), ...market, fills: await fillCount(now), positions: {}, bids: {}, usable: {} };
    for (const [symbol, quote] of Object.entries(quotes)) view.usable[symbol] = quote.usable;
    for (const p of positions) {
      const quote = quotes[p.symbol];
      view.positions[p.symbol] = { qty: p.qty, cost: Number(p.avg_cost), opened: Date.parse(p.opened_at) || null };
      // without two sources that agree, the venue's own mark has to do
      view.bids[p.symbol] = quote?.usable ? quote.bid : p.mark_price ? Number(p.mark_price) : null;
    }
    state.engine ??= { ...newState(now, view.equity), startEquity: Number(account.starting_cash) };
    return { view, quotes };
  }

  // Runs the jobs side by side. One that fails is reported and does not stop the others.
  async function attempt(jobs) {
    for (const { status, reason } of await Promise.allSettled(jobs)) {
      if (status === 'rejected') journal.event('problem', { message: reason.message });
    }
  }

  const mode = ({ split, guarded, banked, floor }) => ({ split, guarded, banked, floor });

  async function step() {
    await attempt([settlePending()]);
    const { view, quotes } = await look();
    const before = JSON.stringify(mode(state.engine));
    const { closes, buys } = decide(state.engine, view, profile);
    save();
    if (JSON.stringify(mode(state.engine)) !== before) journal.event('mode', { ...mode(state.engine), equity: view.equity });
    for (const one of closes) journal.event('close', one);
    for (const one of buys) journal.event('buy', one);
    await attempt([...closes.map((c) => close(c)), ...buys.map((b) => buy(b, quotes[b.symbol]))]);
    if (stopsOut || Object.keys(state.engine.open).length) await attempt([protect()]);
    return view;
  }

  return { start, step, state: () => state };
}
