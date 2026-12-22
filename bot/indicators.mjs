// Price arithmetic on 1-minute candles { t, o, h, l, c, v }, oldest first.

const MINUTE = 60_000;

// Whole bars only, aligned to the clock. A bar with a missing minute is left out.
export function aggregate(candles, minutes) {
  const span = minutes * MINUTE;
  const bars = [];
  let bar = null;
  let count = 0;
  for (const c of candles) {
    const t = Math.floor(c.t / span) * span;
    if (bar?.t === t) {
      bar.h = Math.max(bar.h, c.h);
      bar.l = Math.min(bar.l, c.l);
      bar.c = c.c;
      bar.v += c.v;
      count += 1;
    } else {
      bar = { t, o: c.o, h: c.h, l: c.l, c: c.c, v: c.v };
      count = 1;
    }
    if (count === minutes) bars.push(bar);
  }
  return bars;
}

export function ema(values, period) {
  const weight = 2 / (period + 1);
  const out = [];
  for (const value of values) out.push(out.length ? out.at(-1) + weight * (value - out.at(-1)) : value);
  return out;
}

// Wilder's RSI. 50 until there is enough data.
export function rsi(values, period) {
  const out = values.map(() => 50);
  let gain = 0;
  let loss = 0;
  for (let i = 1; i < values.length; i++) {
    const move = values[i] - values[i - 1];
    // a plain average for the first `period` moves, then Wilder's running one
    const keep = i <= period ? 1 : (period - 1) / period;
    gain = gain * keep + Math.max(move, 0) / period;
    loss = loss * keep + Math.max(-move, 0) / period;
    if (i >= period) out[i] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  }
  return out;
}

// Distance of the last close from the volume-weighted mean, in volume-weighted sigmas.
export function vwapZ(candles) {
  const typical = (c) => (c.h + c.l + c.c) / 3;
  let volume = 0;
  let paid = 0;
  for (const c of candles) {
    volume += c.v;
    paid += typical(c) * c.v;
  }
  if (!(volume > 0)) return null;
  const mean = paid / volume;
  let spread = 0;
  for (const c of candles) spread += c.v * (typical(c) - mean) ** 2;
  const sigma = Math.sqrt(spread / volume);
  if (sigma < mean * 1e-9) return null; // a flat price leaves only rounding noise
  return (candles.at(-1).c - mean) / sigma;
}
