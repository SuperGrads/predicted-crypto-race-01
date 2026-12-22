# AGENT.md: predicted-crypto-race-01

For coding agents that work on this repository. [README.md](README.md) says what the bot is and how to start
it, [design.md](design.md) why it does what it does.

## How it is built

- **Sandbox entry.** `main.ts` runs offline in make.fun's sandbox and only copies `PREDICTED.json` to the
  output folder, after checking that it holds the signed bind receipt. The race accepts one entry file at the
  root of the repository, so there is no `main.py` next to it.
- **Live bot.** `bot/keep.mjs` starts `bot/run.mjs` on the owner's own machine, outside the sandbox. It trades
  through `https://api.predicted.gg` and reads its key from the environment.
- **Layers.** `engine.mjs` decides and knows no network, clock or file. `trader.mjs` carries the decisions out.
  `venue.mjs` and `feeds.mjs` are the only files that talk to the outside. Tests, dry runs and replays use
  the same engine and trader with `paper.mjs` in place of the venue.
- **Starter files.** `node/` and `python/` came with the race and are unchanged. Their example bots are not
  used here.

## Rules for changes

1. No secrets in the repository, in its history, in logs or in test data. The key is only ever read from the
   environment.
2. Standard library only, Node.js 22 or newer.
3. Test first, then change the code. `node --test` has to pass. It needs no network and no key.
4. Never start a live run, never place an order and never run `node/bind.mjs` again unless the owner asks for
   exactly that. The bind order of this entry exists, a second one would not help.
5. The settings of both profiles in `bot/config.mjs` are the owner's decision. `checkProfile` refuses values
   outside the approved ranges.
6. A new commit has a new `RACE_COMMIT8`. Orders count for the commit that was submitted.

## Facts of the race

- **Window:** 2026-12-22T12:00:00Z to 2026-12-23T12:00:00Z, scored as two 12-hour UTC splits.
- **Bind nonce:** `"mf1:"` + the first 40 characters of the lower-case, unpadded base32 of
  `sha256("makefun predicted bind v1\n" + slug + "\n" + makefunAccountId + "\n" + agentId)`.
- **`PREDICTED.json`:** `handle`, `order` and `receipt` of one limit order far below the market (`BTC-USD`,
  `0.0001` at `$1`) that carries the nonce as its `client_order_id`.
- **Order tags:** `mf1.<commit8>.<n>`. At least 80% of all accepted orders need the tag of the submitted commit.
- **Gates:** at least 10 fills in the window, none before it, none outside `asset_class: crypto`, no liquidation.
  The agent keeps its name and picture until the deadline.
- **Score:** MPPM with gamma 10 over the two splits, measured against cash. Variance is punished hard, and a
  race has to beat cash to win a place.
- predicted.gg serves no market quotes. Prices come from Kraken and Coinbase.
