// What the engine needs to know about the market, from 1-minute candles.
import { aggregate, ema, rsi, vwapZ } from './indicators.mjs';

const MINUTE = 60_000;
const BAR = 5; // minutes per signal bar
const RECENT = 3; // bars in which a pullback still counts
const VWAP_MINUTES = 240;

function zAt(candles, end) {
  const start = end - VWAP_MINUTES * MINUTE;
  if (candles[0].t > start) return null;
  const window = candles.filter((c) => c.t >= start && c.t < end);
  // an exchange may skip a minute without trades, but not many
  return window.length < VWAP_MINUTES * 0.95 ? null : vwapZ(window);
}

// Pullback and confirmation for one coin at its last closed 5-minute bar, or null without enough history.
export function coinSignal(candles) {
  const bars = aggregate(candles, BAR);
  const recent = bars.slice(-RECENT);
  if (recent.length < RECENT) return null;
  const [last, previous] = [recent.at(-1), recent.at(-2)];
  if (last.t - recent[0].t !== (RECENT - 1) * BAR * MINUTE) return null;
  const z = recent.map((bar) => zAt(candles, bar.t + BAR * MINUTE));
  if (z.includes(null)) return null;
  return {
    barEnd: last.t + BAR * MINUTE,
    z,
    rsi: rsi(bars.map((bar) => bar.c), 14).slice(-RECENT),
    up: last.c > last.o && last.c > previous.c,
  };
}

// True when BTC is falling hard: worse than -1% in an hour, or under a falling 15-minute EMA20.
// A close under the average pulls the average down, so "under it" already says that it falls.
export function marketBlocked(btcCandles) {
  const bars = aggregate(btcCandles, 15);
  if (bars.length < 30) return null; // the average has not settled yet
  const last = btcCandles.at(-1);
  const hourAgo = btcCandles.findLast((c) => c.t <= last.t - 60 * MINUTE);
  if (last.c / hourAgo.c - 1 < -0.01) return true;
  return bars.at(-1).c < ema(bars.map((bar) => bar.c), 20).at(-1);
}
