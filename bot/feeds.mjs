// Prices and candles from public exchange APIs. Nothing here throws: a source that fails is simply
// missing, and what cannot be confirmed is reported as unusable.
import { coinSignal, marketBlocked } from './signal.mjs';

const MINUTE = 60_000;
const BAR = 5 * MINUTE;
const HOSTS = { kraken: 'https://api.kraken.com', coinbase: 'https://api.exchange.coinbase.com', binance: 'https://api.binance.com' };
const KRAKEN = { 'BTC-USD': 'XXBTZUSD', 'ETH-USD': 'XETHZUSD', 'SOL-USD': 'SOLUSD', 'XRP-USD': 'XXRPZUSD', 'BNB-USD': 'BNBUSD' };
const TOLERANCE = 0.0035; // how far apart the two sources may be
const TRUST = 20_000; // how long a quote counts as current
const CANDLES = 720;

export function createFeed({ symbols, clock, hosts = HOSTS, timeoutMs = 4_000 }) {
  const seen = { kraken: {}, coinbase: {} };
  let latest = { bar: 0, complete: false, market: { signals: Object.fromEntries(symbols.map((s) => [s, null])), blocked: null } };

  async function getJson(url) {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { 'user-agent': 'crypto-race-bot' } });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  }

  async function krakenResult(path) {
    const { error, result } = await getJson(hosts.kraken + path);
    if (error?.length) throw new Error(error.join(', '));
    return result;
  }

  function note(source, symbol, bid, ask, at) {
    if (bid > 0 && ask >= bid && ask < bid * 1.01) seen[source][symbol] = { bid, ask, at };
  }

  async function askKraken(at) {
    const result = await krakenResult(`/0/public/Ticker?pair=${symbols.map((s) => KRAKEN[s]).join(',')}`);
    for (const symbol of symbols) {
      const row = result[KRAKEN[symbol]];
      if (row) note('kraken', symbol, Number(row.b[0]), Number(row.a[0]), at);
    }
  }

  async function askCoinbase(symbol, at) {
    const row = await getJson(`${hosts.coinbase}/products/${symbol}/ticker`);
    note('coinbase', symbol, Number(row.bid), Number(row.ask), at);
  }

  // Kraken's touch, because the venue fills from Kraken's book. Coinbase only confirms it.
  async function quotes() {
    const at = clock.now();
    await Promise.allSettled([askKraken(at), ...symbols.map((s) => askCoinbase(s, at))]);
    const now = clock.now();
    const middle = (q) => (q.bid + q.ask) / 2;
    return Object.fromEntries(
      symbols.map((symbol) => {
        const [a, b] = [seen.kraken[symbol], seen.coinbase[symbol]];
        const current = a && b && now - a.at <= TRUST && now - b.at <= TRUST;
        const usable = Boolean(current && Math.abs(middle(a) / middle(b) - 1) <= TOLERANCE);
        return [symbol, { bid: a?.bid ?? null, ask: a?.ask ?? null, usable }];
      }),
    );
  }

  const candleSources = [
    async (symbol) => {
      const rows = await getJson(`${hosts.binance}/api/v3/klines?symbol=${symbol.replace('-USD', 'USDT')}&interval=1m&limit=${CANDLES}`);
      return rows.map(([t, o, h, l, c, v]) => ({ t, o: Number(o), h: Number(h), l: Number(l), c: Number(c), v: Number(v) }));
    },
    async (symbol) => {
      const result = await krakenResult(`/0/public/OHLC?pair=${KRAKEN[symbol]}&interval=1`);
      const rows = result[KRAKEN[symbol]];
      return rows.map(([t, o, h, l, c, , v]) => ({ t: t * 1000, o: Number(o), h: Number(h), l: Number(l), c: Number(c), v: Number(v) }));
    },
  ];

  // Closed minutes only, from the first source that is up to date.
  async function candles(symbol, now) {
    for (const source of candleSources) {
      try {
        const closed = (await source(symbol)).filter((c) => c.t + MINUTE <= now);
        if (closed.length && now - closed.at(-1).t < 3 * MINUTE) return closed;
      } catch {
        // try the next source
      }
    }
    return null;
  }

  // Signals of the last closed 5-minute bar. Asked again within the bar only while a coin is missing.
  async function market() {
    const now = clock.now();
    const bar = Math.floor(now / BAR) * BAR;
    const settled = now >= bar + 2_000;
    if (!settled || (latest.bar === bar && latest.complete)) return latest.market;
    const lists = await Promise.all(symbols.map((s) => candles(s, now)));
    const signals = Object.fromEntries(symbols.map((s, i) => [s, lists[i] && coinSignal(lists[i])]));
    const btc = lists[symbols.indexOf('BTC-USD')];
    const complete = symbols.every((s) => signals[s]?.barEnd === bar) || now > bar + MINUTE;
    latest = { bar, complete, market: { signals, blocked: btc ? marketBlocked(btc) : null } };
    return latest.market;
  }

  return { quotes, market };
}
