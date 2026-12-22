// Test utilities: a local HTTP server that records requests, a clock that only moves when told to,
// and a bench with the real trader and engine on the paper venue.
import http from 'node:http';
import { createPaper } from '../bot/paper.mjs';
import { createTrader } from '../bot/trader.mjs';

// handler(request) -> { status, headers, json } | { text } | 'drop' (close the socket) | 'hang' (never answer)
export async function serve(t, handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (part) => (body += part));
    req.on('end', async () => {
      const url = new URL(req.url, 'http://localhost');
      const request = { method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: req.headers, body };
      requests.push(request);
      const answer = await handler(request, requests.length);
      if (answer === 'drop') return req.socket.destroy();
      if (answer === 'hang') return;
      res.writeHead(answer.status ?? 200, { 'content-type': 'application/json', ...answer.headers });
      res.end(answer.text ?? JSON.stringify(answer.json));
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

const MIN = 60_000;
export const COMMIT = 'fd52ded3';
export const PRICES = { 'BTC-USD': 45_000, 'ETH-USD': 1_600, 'SOL-USD': 50, 'XRP-USD': 0.75, 'BNB-USD': 440 };
export const TICKS = { 'BTC-USD': '0.1', 'ETH-USD': '0.01', 'SOL-USD': '0.01', 'XRP-USD': '0.00001', 'BNB-USD': '0.01' };
export const calm = { z: [0.5, 0.5, 0.5], rsi: [50, 50, 50], up: true };
export const dip = { z: [-1, -1.5, -1], rsi: [45, 40, 45], up: true };

export function memoryJournal() {
  let saved = null;
  const events = [];
  return {
    events,
    load: () => saved && JSON.parse(saved),
    save: (state) => (saved = JSON.stringify(state)),
    event: (type, data) => events.push({ type, ...data }),
  };
}

// wrap: { call: (paper, bench) => replacement } lets a test break single calls of the venue.
export async function bench({ profile, start, depth = {}, wrap = {} }) {
  const clock = fakeClock(start + 5_000);
  const paper = createPaper({ clock, slip: 0, depth });
  const book = Object.fromEntries(Object.entries(PRICES).map(([s, p]) => [s, { bid: p, ask: p, usable: true }]));
  const b = { clock, paper, book, journal: memoryJournal(), shape: dip, blocked: false };
  b.price = (changes) => {
    for (const [symbol, p] of Object.entries(changes)) book[symbol] = { ...book[symbol], bid: p, ask: p };
    paper.mark(book);
  };
  b.price({});
  const feed = {
    quotes: async () => structuredClone(book),
    market: async () => {
      const barEnd = Math.floor(clock.now() / (5 * MIN)) * 5 * MIN;
      return { signals: Object.fromEntries(Object.keys(PRICES).map((s) => [s, b.shape && { barEnd, ...b.shape }])), blocked: b.blocked };
    },
  };
  // a new process with the same journal and the same venue
  b.boot = async () => {
    const venue = { ...paper };
    for (const [name, make] of Object.entries(wrap)) venue[name] = make(paper, b);
    b.trader = createTrader({ venue, feed, clock, profile, commit8: COMMIT, journal: b.journal, ticks: TICKS });
    await b.trader.start();
  };
  b.wait = async (ms) => {
    for (const end = clock.now() + ms; clock.now() < end; ) {
      await clock.sleep(5_000);
      await b.trader.step();
    }
  };
  b.held = async () => Object.fromEntries((await paper.positions()).map((p) => [p.symbol, p]));
  b.orders = async () => (await paper.recentOrders()).reverse();
  b.stops = async () => (await paper.openOrders()).filter((o) => o.type === 'stop');
  b.numbers = async () => (await b.orders()).map((o) => Number(o.client_order_id.split('.')[2]));
  await b.boot();
  return b;
}

export function fakeClock(start) {
  const clock = {
    time: start,
    waits: [],
    now: () => clock.time,
    sleep: async (ms) => {
      clock.waits.push(ms);
      clock.time += ms;
    },
  };
  return clock;
}
