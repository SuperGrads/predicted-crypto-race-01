import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFeed } from '../bot/feeds.mjs';
import { fakeClock, serve } from './helpers.mjs';

const MIN = 60_000;
const NOON = Date.parse('2026-12-22T14:00:00Z');
const SYMBOLS = ['BTC-USD', 'ETH-USD'];
const KRAKEN = { XXBTZUSD: 45_000, XETHZUSD: 1_700 };

// Answers in the shapes the three exchanges use. Each test overrides what it breaks.
function exchanges(changes = {}) {
  const rows = (now, price) => Array.from({ length: 720 }, (_, i) => [now - (719 - i) * MIN, price + (i % 7)]);
  const answers = {
    krakenTicker: () => ({ json: { error: [], result: Object.fromEntries(Object.entries(KRAKEN).map(([k, p]) => [k, { a: [`${p + 1}`, '1', '1.0'], b: [`${p}`, '2', '2.0'], c: [`${p}`, '0.1'] }])) } }),
    coinbase: (r) => {
      const p = r.path.includes('BTC') ? 45_000 : 1_700;
      return { json: { bid: `${p}`, ask: `${p + 1}`, price: `${p}`, size: '0.1', time: '2026-12-22T14:00:00Z', trade_id: 1, volume: '5' } };
    },
    binance: (r, now) => ({ json: rows(Math.floor(now / MIN) * MIN, r.query.symbol === 'BTCUSDT' ? 45_000 : 1_700).map(([t, p]) => [t, `${p}`, `${p + 1}`, `${p - 1}`, `${p}`, '3.5', t + MIN - 1, '1', 9, '1', '1', '0']) }),
    krakenCandles: (r, now) => ({ json: { error: [], result: { XXBTZUSD: rows(Math.floor(now / MIN) * MIN, 45_000).map(([t, p]) => [t / 1000, `${p}`, `${p + 1}`, `${p - 1}`, `${p}`, `${p}`, '3.5', 9]), last: 1 } } }),
    ...changes,
  };
  return answers;
}

async function setup(t, changes, options = {}) {
  const clock = fakeClock(NOON + 4_000);
  const answers = exchanges(changes);
  const server = await serve(t, (r) => {
    if (r.path === '/0/public/Ticker') return answers.krakenTicker(r, clock.now());
    if (r.path === '/0/public/OHLC') return answers.krakenCandles(r, clock.now());
    if (r.path.startsWith('/products/')) return answers.coinbase(r, clock.now());
    return answers.binance(r, clock.now());
  });
  const feed = createFeed({ symbols: SYMBOLS, clock, hosts: { kraken: server.url, coinbase: server.url, binance: server.url }, ...options });
  return { feed, clock, answers, requests: server.requests };
}

test('two sources that agree make a price usable, and Kraken gives the price', async (t) => {
  const { feed } = await setup(t, { coinbase: (r) => ({ json: { bid: r.path.includes('BTC') ? '45040' : '1701', ask: r.path.includes('BTC') ? '45041' : '1702' } }) });
  const quotes = await feed.quotes();
  assert.deepEqual(quotes['BTC-USD'], { bid: 45_000, ask: 45_001, usable: true });
  assert.deepEqual(quotes['ETH-USD'], { bid: 1_700, ask: 1_701, usable: true });
});

test('sources more than 0.35% apart make only that coin unusable', async (t) => {
  const { feed } = await setup(t, { coinbase: (r) => ({ json: { bid: r.path.includes('BTC') ? '45200' : '1700', ask: r.path.includes('BTC') ? '45201' : '1701' } }) });
  const quotes = await feed.quotes();
  assert.equal(quotes['BTC-USD'].usable, false);
  assert.equal(quotes['ETH-USD'].usable, true);
});

test('a source that stops answering is trusted for 20 seconds and no longer', async (t) => {
  const { feed, clock, answers } = await setup(t);
  await feed.quotes();
  answers.coinbase = () => 'drop';
  clock.time += 15_000;
  assert.equal((await feed.quotes())['BTC-USD'].usable, true);
  clock.time += 10_000;
  assert.equal((await feed.quotes())['BTC-USD'].usable, false);
});

test('an error message, a crossed book or a zero price never becomes a quote', async (t) => {
  const broken = [
    () => ({ json: { error: ['EGeneral:Too many requests'] } }),
    () => ({ json: { error: [], result: { XXBTZUSD: { a: ['44000'], b: ['45000'] }, XETHZUSD: { a: ['0'], b: ['0'] } } } }),
    () => ({ status: 502, text: '<html>bad gateway</html>' }),
  ];
  for (const krakenTicker of broken) {
    const { feed } = await setup(t, { krakenTicker });
    const quotes = await feed.quotes();
    assert.deepEqual(SYMBOLS.map((s) => quotes[s].usable), [false, false]);
  }
});

test('a source that hangs does not hold the loop', async (t) => {
  const { feed } = await setup(t, { coinbase: () => 'hang' }, { timeoutMs: 60 });
  assert.equal((await feed.quotes())['BTC-USD'].usable, false);
});

test('signals are read from closed minutes, once per 5-minute bar', async (t) => {
  const { feed, clock, requests } = await setup(t);
  const market = await feed.market();
  assert.equal(market.signals['BTC-USD'].barEnd, NOON);
  assert.equal(market.signals['ETH-USD'].barEnd, NOON);
  assert.equal(market.blocked, false);
  const asked = requests.length;
  clock.time += 60_000;
  assert.deepEqual(await feed.market(), market);
  assert.equal(requests.length, asked, 'no new request inside the bar');
  clock.time = NOON + 5 * MIN + 4_000;
  assert.equal((await feed.market()).signals['BTC-USD'].barEnd, NOON + 5 * MIN);
});

test('the minute still being traded is not used', async (t) => {
  // the open minute carries a crash that must not reach the regime filter
  const { feed } = await setup(t, {
    binance: (r, now) => {
      const { json } = exchanges().binance(r, now);
      json.at(-1)[4] = '20000';
      return { json };
    },
  });
  assert.equal((await feed.market()).blocked, false);
});

test('Kraken candles step in when Binance fails, and it is not an error when both fail', async (t) => {
  const one = await setup(t, { binance: () => ({ status: 451, json: { code: 0 } }) });
  const market = await one.feed.market();
  assert.equal(market.signals['BTC-USD'].barEnd, NOON);
  assert.equal(market.blocked, false);

  const none = await setup(t, { binance: () => 'drop', krakenCandles: () => ({ json: { error: ['EService:Unavailable'] } }) });
  const empty = await none.feed.market();
  assert.deepEqual(empty.signals, { 'BTC-USD': null, 'ETH-USD': null });
  assert.equal(empty.blocked, null);
});

test('a bar that is not complete yet is asked for again', async (t) => {
  const { feed, clock, answers } = await setup(t);
  const good = answers.binance;
  answers.binance = (r, now) => good(r, now - 5 * MIN); // the exchange is late
  answers.krakenCandles = () => 'drop';
  assert.notEqual((await feed.market()).signals['BTC-USD']?.barEnd, NOON);
  answers.binance = good;
  clock.time += 5_000;
  assert.equal((await feed.market()).signals['BTC-USD'].barEnd, NOON);
});
