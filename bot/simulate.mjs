// Runs the real trader and engine through one race day, on recorded candles and the paper venue.
import { RACE, UNIVERSE } from './config.mjs';
import { DEPTH, createPaper } from './paper.mjs';
import { coinSignal, marketBlocked } from './signal.mjs';
import { createTrader } from './trader.mjs';

const MINUTE = 60_000;
const BAR = 5;
const HISTORY = 720; // minutes of candles behind every signal, as in the live feed
const DAY = 1_440;
const FLOOR_FROM = DAY - 180;
const HALF_SPREAD = { 'BTC-USD': 0.00001, 'ETH-USD': 0.00004, 'SOL-USD': 0.00009, 'XRP-USD': 0.00003, 'BNB-USD': 0.0002 };

// candles: { symbol: [{ t, o, h, l, c, v }] }, the same minutes for every coin and no gaps.
export function prepare(candles) {
  const known = new Map();
  return {
    candles,
    // What the live feed would say when minute i begins and a 5-minute bar has just closed.
    at(i) {
      if (!known.has(i)) {
        const before = (symbol) => candles[symbol].slice(Math.max(0, i - HISTORY), i);
        const signals = Object.fromEntries(UNIVERSE.map((s) => [s, coinSignal(before(s))]));
        known.set(i, { signals, blocked: marketBlocked(before('BTC-USD')) });
      }
      return known.get(i);
    },
  };
}

// Open, then the extreme on the way, then the other extreme, then the close.
const path = ({ o, h, l, c }) => (c >= o ? [o, l, h, c] : [o, h, l, c]);

// from: index of the candle at which the race window opens. late: minutes until the bot starts.
export async function simulateRace(market, from, profile, { late = 150 } = {}) {
  const { candles } = market;
  const shift = RACE.start - candles['BTC-USD'][from].t;
  const clock = {
    time: RACE.start + late * MINUTE,
    now: () => clock.time,
    sleep: async (ms) => {
      clock.time += ms;
    },
  };
  const paper = createPaper({ clock, depth: DEPTH });
  const events = [];
  let quotes = {};
  let signals = { signals: {}, blocked: null };
  const trader = createTrader({
    venue: paper,
    feed: { quotes: async () => quotes, market: async () => signals },
    clock,
    profile,
    commit8: '00000000',
    journal: { load: () => null, save() {}, event: (type, data) => events.push({ type, ...data }) },
    ticks: Object.fromEntries((await paper.instruments()).map((i) => [i.symbol, i.price_increment])),
  });

  const holding = () => Object.keys(trader.state().engine?.open ?? {}).length > 0;
  const equity = async () => Number((await paper.account()).equity);
  let highest = 0; // equity
  let peak = 0; // most ever deployed, at cost, as a share of the highest equity until then

  function setPrices(prices) {
    quotes = Object.fromEntries(
      UNIVERSE.map((s) => [s, { bid: prices[s] * (1 - HALF_SPREAD[s]), ask: prices[s] * (1 + HALF_SPREAD[s]), usable: true }]),
    );
    paper.mark(quotes);
  }

  async function step() {
    await trader.step();
    highest = Math.max(highest, await equity());
    if (!holding()) return;
    const cost = (await paper.positions()).reduce((sum, p) => sum + Number(p.qty) * Number(p.avg_cost), 0);
    peak = Math.max(peak, cost / highest);
  }

  // A price that jumps over a target would be sold at the top of the jump. Stop at the target first.
  async function pauseAtTargets(prices) {
    const first = { ...prices };
    for (const { symbol, avg_cost } of await paper.positions()) {
      const target = (Number(avg_cost) * (1 + profile.takeProfit) * (1 + 1e-9)) / (1 - HALF_SPREAD[symbol]);
      if (prices[symbol] > target && quotes[symbol].bid < target) first[symbol] = target;
    }
    if (UNIVERSE.every((s) => first[s] === prices[s])) return;
    setPrices(first);
    await step();
  }

  const priceAt = (i, k) => Object.fromEntries(UNIVERSE.map((s) => [s, path(candles[s][i])[k]]));
  setPrices(priceAt(from + late, 0));
  await trader.start();

  let atSplit = 100_000;
  for (let minute = late; minute < DAY; minute++) {
    const i = from + minute;
    const began = RACE.start + minute * MINUTE;
    if (began === RACE.split) atSplit = await equity();
    const newBar = minute % BAR === 0;
    if (newBar) {
      const { signals: raw, blocked } = market.at(i);
      signals = { signals: Object.fromEntries(UNIVERSE.map((s) => [s, raw[s] && { ...raw[s], barEnd: raw[s].barEnd + shift }])), blocked };
    }
    for (let k = 0; k < 4; k++) {
      clock.time = Math.max(clock.time, began + 5_000 + k * 15_000);
      // with nothing held there is nothing to decide between two bars, except for the fill floor
      if (!holding() && !(k === 0 && (newBar || minute >= FLOOR_FROM))) continue;
      const prices = priceAt(i, k);
      if (holding()) await pauseAtTargets(prices);
      setPrices(prices);
      await step();
    }
  }

  const end = await equity();
  return {
    equity: end,
    splits: [atSplit / 100_000 - 1, end / atSplit - 1],
    fills: await paper.windowFills(),
    orders: (await paper.recentOrders()).reverse(),
    openOrders: (await paper.openOrders()).length,
    holding: (await paper.positions()).length,
    peak,
    events,
  };
}
