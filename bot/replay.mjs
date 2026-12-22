// Compares the two profiles on past prices, with the same trader and engine as the live bot.
//   node bot/replay.mjs [--days 90] [--late 150]
// late: minutes between the opening of the window and the start of the bot.
// Candles come from Binance's public API and are kept in data/, which git ignores.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { PROFILES, UNIVERSE } from './config.mjs';
import { prepare, simulateRace } from './simulate.mjs';
import { describe, mirror } from './stats.mjs';

const MINUTE = 60_000;
const DAY = 1_440;
const WARM_UP = 720;
const APART = 360; // a race window opens every 6 hours
const WORKERS = 3;
const DATA = join(dirname(fileURLToPath(import.meta.url)), '..', 'data');

async function candlesOfDay(symbol, start) {
  const file = join(DATA, `${symbol}-${new Date(start).toISOString().slice(0, 10)}.json`);
  if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'));
  const rows = [];
  for (const half of [0, 720]) {
    const url = `https://api.binance.com/api/v3/klines?symbol=${symbol.replace('-USD', 'USDT')}&interval=1m&startTime=${start + half * MINUTE}&limit=720`;
    const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error(`${symbol}: HTTP ${response.status}`);
    rows.push(...(await response.json()));
  }
  if (rows.length !== DAY || rows.some((row, i) => row[0] !== start + i * MINUTE)) throw new Error(`${file}: minutes are missing`);
  const bars = rows.map((row) => row.slice(1, 6).map(Number));
  writeFileSync(file, JSON.stringify(bars));
  return bars;
}

const readDays = (symbol, days) =>
  days.flatMap((start) => {
    const bars = JSON.parse(readFileSync(join(DATA, `${symbol}-${new Date(start).toISOString().slice(0, 10)}.json`), 'utf8'));
    return bars.map(([o, h, l, c, v], i) => ({ t: start + i * MINUTE, o, h, l, c, v }));
  });

// One worker: every window that opens inside its days, for both profiles.
async function work({ days, first, last, mirrored, late }) {
  const real = Object.fromEntries(UNIVERSE.map((s) => [s, readDays(s, days)]));
  const market = prepare(mirrored ? mirror(real) : real);
  const runs = { cautious: [], leader: [] };
  for (let from = first; from < last && from + DAY <= days.length * DAY; from += APART) {
    for (const profile of Object.values(PROFILES)) {
      const { equity, splits, fills, holding, openOrders, events } = await simulateRace(market, from, profile, { late });
      const entries = events.filter((e) => e.type === 'buy' && !e.floor).length;
      const problems = events.filter((e) => e.type === 'problem' || e.reason === 'cash_only').length;
      runs[profile.name].push({ equity, splits, fills, holding, openOrders, entries, problems });
    }
  }
  return runs;
}

function table(blocks) {
  const percent = (digits) => (x) => `${(100 * x).toFixed(digits)}%`;
  const rows = [
    ['races', (d) => String(d.races)],
    ['made an entry', (d) => percent(0)(d.traded)],
    ['mean result', (d) => percent(2)(d.mean)],
    ['median result', (d) => percent(2)(d.median)],
    ['worst 5% below', (d) => percent(2)(d.worst5)],
    ['worst split', (d) => percent(2)(d.worstSplit)],
    ['score above 0', (d) => percent(0)(d.scored)],
    ['above +0.07%', (d) => percent(0)(d.above(0.0007))],
    ['above +0.22%', (d) => percent(0)(d.above(0.0022))],
    ['above +0.74%', (d) => percent(0)(d.above(0.0074))],
    ['above +1.03%', (d) => percent(0)(d.above(0.0103))],
    ['race rules broken', (d) => String(d.broken)],
  ];
  const columns = blocks.flatMap(({ title, runs }) => Object.keys(PROFILES).map((name) => ({ title, name, figures: describe(runs[name]) })));
  const line = (label, cells) => console.log(label.padEnd(20) + cells.map((cell) => cell.padStart(14)).join(''));
  line('', columns.map((c) => c.title));
  line('', columns.map((c) => c.name));
  for (const [label, show] of rows) line(label, columns.map((c) => show(c.figures)));
}

async function main() {
  const { values } = parseArgs({ options: { days: { type: 'string', default: '90' }, late: { type: 'string', default: '150' } } });
  const count = Number(values.days);
  const late = Number(values.late);
  if (!(count >= 4) || !(late >= 0) || late % 5) throw new Error('--days needs 4 or more, --late a multiple of 5');
  mkdirSync(DATA, { recursive: true });
  const today = Math.floor(Date.now() / (DAY * MINUTE)) * DAY * MINUTE;
  const days = Array.from({ length: count }, (_, i) => today - (count - i) * DAY * MINUTE);

  const missing = days.flatMap((day) => UNIVERSE.map((symbol) => [symbol, day]));
  await Promise.all(Array.from({ length: 6 }, async () => {
    for (let next = missing.pop(); next; next = missing.pop()) await candlesOfDay(...next);
  }));

  // thirds of the period, each as it was and mirrored
  const third = Math.ceil(count / 3);
  const jobs = [];
  for (let part = 0; part < 3; part++) {
    const begin = part * third;
    const slice = days.slice(Math.max(0, begin - 1), begin + third + 1);
    const lead = begin ? DAY : 0;
    const first = Math.max(WARM_UP, lead);
    for (const mirrored of [false, true]) jobs.push({ part, days: slice, first, last: lead + third * DAY, mirrored, late });
  }
  const done = [];
  await Promise.all(Array.from({ length: WORKERS }, async () => {
    for (let job = jobs.shift(); job; job = jobs.shift()) {
      const { part } = job;
      const runs = await new Promise((resolve, reject) => {
        const worker = new Worker(new URL(import.meta.url), { workerData: job });
        worker.once('message', resolve);
        worker.once('error', reject);
      });
      done.push({ part, runs });
    }
  }));
  const gather = (parts) => Object.fromEntries(Object.keys(PROFILES).map((name) => [name, done.filter((d) => parts.includes(d.part)).flatMap((d) => d.runs[name])]));
  console.log(`${count} days up to ${new Date(today).toISOString().slice(0, 10)}, a window every 6 hours, prices as they were and mirrored, bot started ${late} min late`);
  table([{ title: `first ${2 * third} days`, runs: gather([0, 1]) }, { title: `last ${count - 2 * third} days`, runs: gather([2]) }]);
}

if (isMainThread) {
  main().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
} else {
  parentPort.postMessage(await work(workerData));
}
