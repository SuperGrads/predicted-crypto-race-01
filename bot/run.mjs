// The bot.
//   dry run:  node bot/run.mjs --profile cautious [--minutes 5]
//   live:     node --env-file=<file with CT_API_KEY> bot/run.mjs --profile leader --live
// A dry run uses live prices and a paper venue. It logs every order and sends none.
// Exit code 2 means the launch itself is wrong and starting again will not help.
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RACE, UNIVERSE, readLaunch } from './config.mjs';
import { createFeed } from './feeds.mjs';
import { createJournal } from './journal.mjs';
import { onlyCopy } from './lock.mjs';
import { createPaper } from './paper.mjs';
import { createTrader } from './trader.mjs';
import { createVenue } from './venue.mjs';

const PORT = { live: 47_821, cautious: 47_822, leader: 47_823 };
const STATE = join(dirname(fileURLToPath(import.meta.url)), '..', 'state');
const STEP = 5_000;
const REPORT = 60_000;
const DEPTH = { 'BTC-USD': 15_000, 'ETH-USD': 15_000, 'SOL-USD': 15_000, 'XRP-USD': 5_000, 'BNB-USD': 5_000 };

const clock = { now: Date.now, sleep: (ms) => new Promise((done) => setTimeout(done, ms)) };
const say = (text) => console.log(`${new Date().toLocaleTimeString('en-GB')}  ${text}`);
const usd = (x) => `$${Number(x).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const percent = (x) => `${x >= 0 ? '+' : ''}${(100 * x).toFixed(3)}%`;

const words = {
  buy: (e) => `BUY ${e.symbol} for ${usd(e.usd)}${e.floor ? ' (fill floor)' : ''}`,
  close: (e) => `CLOSE ${e.symbol} (${e.reason})`,
  order: (e) => `  order ${JSON.stringify(e.request)}`,
  result: (e) => `  ${e.id} ${e.status}${e.reason ? ` ${e.reason}` : ''}${Number(e.filled_qty) > 0 ? ` ${e.filled_qty} at ${e.avg_fill_price}` : ''}`,
  settled: (e) => `  ${e.id} looked up: ${e.status}`,
  mode: (e) => `SPLIT ${e.split + 1}: guard ${e.guarded ? 'TRIPPED' : 'ok'}, gain ${e.banked ? 'BANKED' : 'not banked'}, fill floor ${e.floor ? 'on' : 'off'}`,
  problem: (e) => `PROBLEM ${e.message}`,
};

function report({ now, equity, positions, bids, blocked }, { engine, n }) {
  const held = Object.entries(positions).map(([symbol, { qty, cost }]) => `${symbol} ${usd(qty * cost)} ${bids[symbol] ? percent(bids[symbol] / cost - 1) : ''}`);
  const waiting = engine.banked
    ? 'gain banked, done'
    : engine.guarded
      ? 'split guard, waiting for the next split'
      : now < engine.pausedUntil
        ? 'pause after a close'
        : blocked === null
          ? 'no candles'
          : blocked
            ? 'BTC is falling, no entries'
            : 'waiting for a pullback';
  say(`equity ${usd(equity)} ${percent(equity / engine.startEquity - 1)} | ${held.join(', ') || waiting} | orders ${n}`);
}

async function main() {
  let launch;
  let release;
  try {
    launch = readLaunch(process.argv.slice(2), process.env);
    release = await onlyCopy(launch.live ? PORT.live : PORT[launch.profile.name]);
  } catch (err) {
    console.error(err.message);
    process.exitCode = 2;
    return;
  }
  const { live, profile, commit8, apiKey, handle } = launch;
  const api = apiKey && createVenue({ apiKey, handle, clock });
  const paper = live ? null : createPaper({ clock, equity: api ? Number((await api.account()).equity) : 100_000, depth: DEPTH });
  const venue = paper ?? api;

  const listed = (await (api ?? paper).instruments()).filter((i) => i.tradable && !i.close_only && i.status === 'active');
  const symbols = UNIVERSE.filter((symbol) => listed.some((i) => i.symbol === symbol));
  if (symbols.length < 3 || !symbols.includes('BTC-USD')) throw new Error(`only ${symbols.join(', ') || 'nothing'} can be traded, that is not enough`);
  const ticks = Object.fromEntries(listed.map((i) => [i.symbol, i.price_increment]));

  const feed = createFeed({ symbols, clock });
  const { quotes } = feed;
  if (paper) {
    feed.quotes = async () => {
      const latest = await quotes();
      paper.mark(latest);
      return latest;
    };
  }

  const file = createJournal(join(STATE, live ? 'live' : `dry-${profile.name}`));
  const journal = {
    load: () => (live ? file.load() : null), // the paper venue starts empty, so a dry run does too
    save: file.save,
    event(type, data) {
      file.event(type, data);
      say(words[type](data));
    },
  };
  const trader = createTrader({ venue, feed, clock, profile, commit8, journal, ticks });
  await trader.start();
  file.event('start', { live, profile: profile.name, commit8, symbols, n: trader.state().n });
  say(`${live ? 'LIVE' : 'DRY RUN, nothing is sent'} | profile ${profile.name} | orders mf1.${commit8}.${trader.state().n + 1} and up | ${symbols.join(' ')}`);

  let stopping = false;
  process.on('SIGINT', () => {
    stopping = true;
    say('stopping after this step, stops at the venue stay in place');
  });

  const end = Math.min(RACE.end, clock.now() + launch.minutes * 60_000);
  let failures = 0;
  let reported = 0;
  while (!stopping && clock.now() < end) {
    const began = clock.now();
    try {
      const view = await trader.step();
      failures = 0;
      if (began - reported >= REPORT) {
        reported = began;
        report(view, trader.state());
      }
    } catch (err) {
      failures = Math.min(failures + 1, 6);
      journal.event('problem', { message: err.message });
    }
    await clock.sleep(Math.max(0, STEP - (clock.now() - began)) + failures * STEP);
  }
  say(clock.now() >= RACE.end ? 'the race is over' : 'stopped');
  await release();
}

main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
