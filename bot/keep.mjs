// Starts the bot, and starts it again when it dies. The arguments go to run.mjs as they are.
//   node --env-file=<file with CT_API_KEY> bot/keep.mjs --profile leader --live
// Use this in a window, not run.mjs: a click into a Windows console holds up whoever writes to it.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ENDED = 0; // the race is over, or Ctrl+C
const WRONG_LAUNCH = 2; // starting again will not help

const show = (text) => process.stdout.write(text);

// Runs the bot once and resolves to its exit code. Its output comes through a pipe, so only this
// process waits when the window is held up, and the bot goes on.
export function launch(program, args, write = show) {
  const bot = spawn(process.execPath, [program, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  bot.stdout.on('data', write);
  bot.stderr.on('data', write);
  return new Promise((done) => bot.once('close', done));
}

export async function keepRunning(start, { pause = 10_000, say = console.log } = {}) {
  for (;;) {
    const code = await start();
    if (code === ENDED || code === WRONG_LAUNCH) return code;
    say(`the bot ended with code ${code}, it starts again in ${pause / 1000} seconds`);
    await new Promise((done) => setTimeout(done, pause));
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const program = fileURLToPath(new URL('run.mjs', import.meta.url));
  process.on('SIGINT', () => {}); // the bot gets Ctrl+C too, wait for it to finish its step
  process.exitCode = await keepRunning(() => launch(program, process.argv.slice(2)));
}
