// Sandbox entrypoint of Saigon Volt Falcon (Node 22, no packages, no network, no secrets).
// Checks PREDICTED.json, the signed receipt that binds the trading agent to this entry, and hands it to
// the grader byte for byte. It does not trade: the live bot, started with bot/keep.mjs, runs outside.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const FILE = 'PREDICTED.json';
const LARGEST = 16_384; // bytes, the limit of the bind_file gate
const NONCE = /^mf1:[a-z2-7]{40}$/; // client_order_id of the bind order; race orders start with mf1.

const from = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const to = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// Throws on anything the bind_file gate would turn down, so that a bad commit fails here with a reason.
function check(bytes: Buffer): void {
  if (bytes.length > LARGEST) throw new Error(`${bytes.length} bytes, more than ${LARGEST}`);
  const { handle, order, receipt } = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (!handle) throw new Error('it names no agent');
  if (!NONCE.test(order?.client_order_id)) throw new Error('its order is not the bind order');
  const same = receipt?.client_order_id === order.client_order_id && receipt?.order_id === order.id;
  if (!same || !receipt.signature) throw new Error('it has no signed receipt for the bind order');
}

try {
  const bytes = readFileSync(join(from, FILE));
  check(bytes);
  mkdirSync(to, { recursive: true });
  writeFileSync(join(to, FILE), bytes);
} catch (err) {
  console.error(`${FILE} from ${from} was not handed over: ${(err as Error).message}`);
  process.exitCode = 1;
}
