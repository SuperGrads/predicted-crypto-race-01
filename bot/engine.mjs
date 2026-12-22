// Decides what to close and what to buy. It has no clock and no network: all it knows comes in
// through `view`, and all it remembers is in `state`, which is plain JSON.
import { RACE } from './config.mjs';

const MINUTE = 60_000;
const BAR = 5 * MINUTE;
const BAR_GRACE = 30_000; // how long to wait for the slowest candle feed
const LAST_ENTRY = RACE.end - 100 * MINUTE;
const FLAT_BY = RACE.end - 10 * MINUTE;
const FLOOR = { from: RACE.end - 180 * MINUTE, needed: 10, target: 12, usd: 20, gap: 2 * MINUTE };

const splitOf = (now) => (now < RACE.split ? 0 : 1);
const mean = (values) => values.reduce((sum, x) => sum + x, 0) / values.length;

export function newState(now, equity) {
  return {
    startEquity: equity,
    split: splitOf(now),
    splitEquity: equity,
    guarded: false, // the split guard has tripped
    banked: false, // the race gain is banked, no more entries
    entries: 0, // in this split
    lastEntry: now,
    pausedUntil: 0,
    lastBar: 0,
    open: {}, // symbol -> { since, closing, floor }
    floor: false,
    floorAt: 0,
  };
}

/*
 view: { now, equity, blocked, fills,
         positions: { symbol: { qty, cost, opened } }, bids: { symbol: number | null },
         usable: { symbol: boolean }, signals: { symbol: signal | null } }
*/
export function decide(state, view, profile) {
  const split = splitOf(view.now);
  if (split !== state.split) Object.assign(state, { split, splitEquity: view.equity, guarded: false, entries: 0 });

  track(state, view, profile);
  if (view.equity <= state.splitEquity * (1 - profile.splitGuard)) state.guarded = true;
  if (!strategyOpen(state) && view.equity >= state.startEquity * (1 + profile.bank)) state.banked = true;

  const closes = [];
  for (const [symbol, position] of Object.entries(view.positions)) {
    const own = state.open[symbol];
    const reason = own.closing ?? closeReason(own, position, view.bids[symbol], state, view, profile);
    if (!reason) continue;
    if (own.floor && !own.closing) state.floorAt = view.now;
    own.closing = reason;
    closes.push({ symbol, reason });
  }

  const buys = [...entries(state, view, profile), ...fillFloor(state, view)];
  for (const { symbol, floor = false } of buys) state.open[symbol] = { since: view.now, closing: null, floor };
  return { closes, buys };
}

const strategyOpen = (state) => Object.values(state.open).some((own) => !own.floor);

// Brings the notes on open positions in line with what the venue says is held.
function track(state, view, profile) {
  for (const [symbol, own] of Object.entries(state.open)) {
    if (view.positions[symbol]) continue;
    if (!own.floor) state.pausedUntil = view.now + profile.pauseMinutes * MINUTE;
    delete state.open[symbol];
  }
  for (const [symbol, position] of Object.entries(view.positions)) {
    state.open[symbol] ??= { since: position.opened ?? view.now, closing: null, floor: false };
  }
}

function closeReason(own, position, bid, state, view, profile) {
  if (view.now >= FLAT_BY) return 'race end';
  if (own.floor) return view.now - own.since >= FLOOR.gap ? 'fill floor' : null;
  if (state.guarded) return 'split guard';
  if (bid !== null && bid <= position.cost * (1 - profile.stopLoss)) return 'stop loss';
  if (bid !== null && bid >= position.cost * (1 + profile.takeProfit)) return 'take profit';
  if (view.now - own.since >= profile.holdMinutes * MINUTE) return 'time stop';
  return null;
}

function entries(state, view, profile) {
  const { now, signals } = view;
  const bar = Math.floor(now / BAR) * BAR;
  if (bar <= state.lastBar) return [];
  const fresh = Object.keys(signals).filter((s) => signals[s]?.barEnd === bar);
  if (fresh.length < Object.keys(signals).length && now < bar + BAR_GRACE) return [];
  state.lastBar = bar;

  if (now < RACE.start || now >= LAST_ENTRY || now < state.pausedUntil) return [];
  if (view.blocked !== false || state.guarded || state.banked) return [];
  if (state.entries >= profile.entriesPerSplit) return [];

  const waited = now - state.lastEntry >= profile.patienceMinutes * MINUTE;
  const pullback = waited ? profile.patientZ : profile.entryZ;
  const pick = profile.basket ? pickBasket : pickSingles;
  const symbols = pick(state, view, profile, fresh, pullback);
  if (!symbols.length) return [];
  state.lastEntry = now;
  state.entries += profile.basket ? 1 : symbols.length;
  return symbols.map((symbol) => ({ symbol, usd: profile.perCoin * view.equity }));
}

function pickBasket(state, view, profile, fresh, pullback) {
  const { signals, usable } = view;
  const basket = profile.basket.filter((s) => s in signals);
  if (strategyOpen(state) || basket.some((s) => state.open[s] || !usable[s])) return [];
  if (fresh.length < 3) return [];
  const lowest = Math.min(...[0, 1, 2].map((k) => mean(fresh.map((s) => signals[s].z[k]))));
  const turned = fresh.filter((s) => signals[s].up).length;
  return lowest <= pullback && turned >= 0.6 * Object.keys(signals).length ? basket : [];
}

function pickSingles(state, view, profile, fresh, pullback) {
  let used = 0;
  for (const [symbol, { qty, cost }] of Object.entries(view.positions)) {
    if (!state.open[symbol].floor) used += (Number(qty) * cost) / view.equity;
  }
  const picks = [];
  for (const symbol of fresh) {
    const { z, rsi, up } = view.signals[symbol];
    const cheap = Math.min(...z) <= pullback || Math.min(...rsi) <= profile.rsiEntry;
    if (!up || !cheap || state.open[symbol] || !view.usable[symbol]) continue;
    if (used + profile.perCoin > profile.totalCap + 1e-9) break;
    if (state.entries + picks.length >= profile.entriesPerSplit) break;
    used += profile.perCoin;
    picks.push(symbol);
  }
  return picks;
}

// Tiny round trips near the end, only when the race minimum of 10 fills is not reached yet.
function fillFloor(state, view) {
  const { now, fills } = view;
  if (now < FLOOR.from || now >= FLAT_BY || fills === null) return [];
  if (fills < FLOOR.needed) state.floor = true;
  if (fills >= FLOOR.target) state.floor = false;
  if (!state.floor || now - state.floorAt < FLOOR.gap) return [];
  if (Object.values(state.open).some((own) => own.floor)) return [];
  const symbol = Object.keys(view.signals).find((s) => !state.open[s] && view.usable[s]);
  if (!symbol) return [];
  state.floorAt = now;
  return [{ symbol, usd: FLOOR.usd, floor: true }];
}
