# Saigon Volt Falcon: strategy and bot design

Long-only crypto spot bot for predicted-crypto-race-01. Race window 2026-12-22T12:00Z to
2026-12-23T12:00Z, scored as two 12-hour splits (boundary 2026-12-23T00:00Z).
One code base, two exposure profiles (`cautious`, `leader`) chosen with a launch flag, so the
choice needs no new commit.

## 1. What the data says

Measured on 90 days of 1-minute candles (2026-09-23 to 2026-12-22, BTC ETH SOL XRP BNB; BNB is not used
in the end, see section 3). The first 60 days were used to choose, the last 30 days only to check. Every
comparison was also run on a mirrored market (prices inverted), because BTC fell 47% in the sample and a
long-only test would otherwise only measure the trend.

1. **There is no entry edge at a 30-90 minute hold.** Pullback entries (1.2 to 1.8 sigma under VWAP,
   with a confirming candle, with or without the regime filter) lose about 18 to 30 bps per trade
   after fees. Entering at fixed times with no signal loses about 24. The fee alone is 20 bps per
   round trip. No condition tested (returns over 15 minutes to 24 hours, volatility, volume, hour of
   day) was significant in both periods.
2. So signals here decide **when**, not **whether**, there is an advantage. Expected return before
   luck is about minus the fees. What the design controls is the number of round trips, the size of a
   loss, and what happens after a gain.
3. Fewer round trips and stopping after the first real gain raised the share of simulated races that
   end above zero by 6 to 12 points in the choosing period and by 9 to 18 points in the check period.
   Section 5 shows what the finished bot does on the same prices.
4. At a 90-minute hold a 1.5% target did better than 0.8%. A trailing stop made results worse.
5. A longer hold gives a better chance of a good day, but it is not an edge either. With a 90-minute hold
   and 1% stops the `leader` basket ended above zero in 29% of 356 simulated races and lost 0.45% on
   average. With 8 hours and 3% stops it was 40% and 0.27% in the same races: fewer round trips, fewer
   fees and fewer stop-outs. (Measured with the final four coins.)

## 2. Venue facts the bot is built around

From the public API contract and about 22,000 public venue events:

- Fills come from Kraken's order book, 250 ms after the order. The fee is 10 bps per side.
- A market order fills only against the displayed size for about 1.3 seconds. The rest is cancelled
  with reason `market_window_over`. Clips of $8,000 in BTC, ETH and SOL and $3,000 in XRP usually fill
  whole, 0.1 to 1.1 bps from mid.
- `volume_cap` refuses about 1% of market orders. It clears after a short wait.
- Orders of $5 fill. Orders of $1 are refused as `notional_too_small`.
- `client_order_id` is an idempotency key: sending the same order again answers the first one.
- Selling more than the holding is refused (`cash_only`). A full close must use the exact `qty` from
  `/v1/positions`.
- A triggered stop is a market order, so on a large position it can fill only in part.
- The venue serves no quotes. Positions are marked at the bid.
- The score measures each split against cash at 4.28% a year (`rf` in the window snapshot). A race has to
  gain about 0.012% to score above 0.

## 3. Data

- **Prices:** Kraken (the book the venue fills from) and Coinbase, both in USD. A price is usable only
  if both answered within 20 seconds and their mids agree within 0.35%. Seen in checks: 0 to 4 bps.
- **Candles for signals:** Binance 1-minute candles, with Kraken as fallback. Signals use only ratios,
  so the USDT quote does not matter.
- If a price is not usable: no new position in that coin. Exits still run, using the venue's own mark.
- **Universe:** BTC-USD, ETH-USD, SOL-USD and XRP-USD. BNB-USD was planned too, but `/v1/instruments`
  does not list it. A coin that is not tradable when the bot starts is left out, and with fewer than
  three the bot refuses to start.

## 4. Strategy

All signals are read once per closed 5-minute candle.

**Regime filter (BTC).** No new position when BTC's 1-hour return is worse than -1.0%, or when BTC's
last closed 15-minute candle is under its 20-period EMA and that EMA is falling. (A close under an EMA
always pulls that EMA down, so the bot checks only the first half.)

**Pullback.** z = (close - VWAP) / sigma over the last 240 minutes, volume weighted. "Session" VWAP
means these trailing 4 hours: the race splits restart at 12:00Z and 00:00Z, and a VWAP anchored there
would have no history just when it is needed.

**Entry.**

- `cautious` buys one coin at a time: z was at or under -1.2 on one of the last three 5-minute closes,
  or RSI(14) was at or under 30, and the last candle closed up and above the previous close.
- `leader` buys the basket ETH, SOL and XRP together: the average z of the universe was at or under
  -1.2 on one of the last three closes, and at least three of the four coins closed up.
- **Patience.** After a set time without an entry, the z threshold becomes 0 (at or under VWAP). With
  the strict threshold alone the leader profile made no trade in about 6 of 10 simulated races, and a
  race without a trade scores just below 0, which wins nothing.

**Exits, first match wins.**

1. Split guard (below).
2. Stop loss under the average entry price: a stop order at the venue, plus a bot-side stop at the
   same level that sells whatever the venue stop left. A holding whose close did not finish keeps a
   stop at the venue until the next try.
3. Take profit.
4. Time stop: 90 minutes for `cautious`, 8 hours for `leader`.
5. Everything flat 10 minutes before the race ends. No entry in the last 100 minutes. A `leader` basket
   bought after 03:50Z on 23 December is therefore closed by the end of the race, not by its time stop.

The levels of both profiles are in section 5.

**Split guard.** If equity falls by the guard percentage below its value at the start of the current
split: cancel, flatten, and open nothing until the next split. Fill-floor orders are the only
exception. The split's starting equity is stored, so a restart keeps it.

The guard is a trigger, not a ceiling on the loss. It sells at the market once equity is through the
level, and in a fast fall the later clips fill lower. The worst split in the replay lost 3.60% with the
leader's 3.0% guard.

**Profit bank.** Once flat and up by the bank percentage on the race, open nothing more. This is the
brief's optional profit lock, applied to the whole race.

**Fill floor.** From 09:00Z on 23 December, if the window shows fewer than 10 fills, make $20 round
trips in BTC or ETH two minutes apart until it shows 12. Twelve such fills cost about $0.24.

## 5. Profiles

| | `cautious` | `leader` |
|---|---|---|
| Position unit | one coin | basket ETH + SOL + XRP |
| Size | 11.5% per coin, at most 3 coins (34.5%) | 88% in equal parts (29.3% each) |
| Entries per split | 3 coins | 3 baskets |
| Stop loss | 0.8% | 3.0% |
| Take profit | 1.5% | 2.0% |
| Time stop | 90 min | 480 min |
| Split guard | 0.8% | 3.0% |
| Profit bank | +0.08% | +0.25% |
| Patience | 180 min | 120 min |
| Pause after a close | 30 min | 30 min |

If the whole leader basket is stopped out, it costs about 2.82% of equity with fees. That is just short
of the 3% guard, so a second basket in the same split is still possible, and any further loss then
trips the guard.

The leader basket leaves out BTC on purpose. Fees are the same for every coin, so a coin that moves more
has a better chance of covering them. Over 90 minutes the typical move is 74 bps for BTC, 84 for XRP, 85
for ETH and 89 for SOL.

**Both profiles on past prices.** `node bot/replay.mjs --days 90 --late 270` runs the real engine and
trader against a paper venue: one race every 6 hours, on prices as they were and mirrored, with the bot
starting 270 minutes after the window opens. Neighbouring races share most of their prices, so the
sample is smaller than the count suggests.

| | `cautious` first 60 days | `leader` first 60 days | `cautious` last 30 days | `leader` last 30 days |
|---|---|---|---|---|
| Races | 476 | 476 | 234 | 234 |
| Mean result | -0.11% | -0.28% | -0.09% | -0.17% |
| Median result | -0.12% | -0.19% | -0.10% | -0.00% |
| Worst 5% end below | -0.42% | -2.84% | -0.47% | -3.09% |
| Worst split | -0.39% | -3.29% | -0.38% | -3.60% |
| Score above 0 | 23% | 41% | 33% | 48% |
| Result above +0.22% | 6% | 36% | 10% | 47% |
| Result above +0.74% | 0% | 21% | 0% | 38% |
| Race rules broken | 0 | 0 | 0 | 0 |

`leader` ends above zero more often and can win much more. It also loses more than twice as much on
average, and its bad days are more than six times as bad.

## 6. Orders

- Every order carries `mf1.<commit8>.<n>`. `n` only grows and is stored **before** the order is sent.
- The full request is journalled first. After a crash the bot asks the venue for that
  `client_order_id` and takes over the answer. It never guesses.
- Large orders go out as clips with one clip in flight per coin. On `volume_cap` the clip is halved
  and retried after a pause. Buying stops if the price has run 0.3% above the decision price.
- To close: cancel the venue stop, wait until that order is final, read the holding again, sell it.
- Sells are always sized from the venue's position, never from memory, so the bot cannot oversell.
- A venue stop whose holding is gone is cancelled. It can be left over when the answer to a sale is lost.

## 7. Running for a day

- `bot/keep.mjs` starts the bot and starts it again if it dies. It stops when the race is over, on
  Ctrl+C, and when the launch itself is wrong.
- The bot writes to its window through a pipe. A click into a Windows console holds up whoever writes to
  it, and without the pipe that would stop the bot until a key is pressed.
- Only one copy can run: the bot holds a loopback port while it lives.
- State is one JSON file, written to a temporary file and renamed, in `state/` (ignored by git).
- Network errors, 429 and 5xx are retried with a growing pause. A failed cycle is logged, not fatal.
- Dry run uses live prices and a paper copy of the venue. It logs every order it would send and sends
  none. `--minutes 5` ends it after five minutes.
- The API key is read from the environment and never logged.

## 8. Rules and gates

| Gate | How it is met |
|---|---|
| tagged_orders >= 80% | every order is tagged; at least 12 tagged against one bind order is 92% |
| window_fills >= 10 | each basket is 6 or more fills; the fill floor covers the rest |
| out_of_class_fills = 0 | the order builder only accepts `asset_class: crypto` and listed symbols |
| liquidation, ruin | long-only spot without leverage, at most 88% deployed |
| no secrets | the key exists only in the environment of the running bot |
| all code in the repository | standard library only, nothing is downloaded and run |

## 9. Where this differs from the brief's proposals

1. "Session" VWAP is a trailing 4-hour window (section 4).
2. The z threshold relaxes after a wait (section 4, Patience).
3. No trailing stop. It was optional, and it made results worse.
4. The profit lock counts over the race, not per split.
5. The leader basket holds three coins of the universe, not all of them.
6. `leader` holds for up to 8 hours with a 3% stop, a 3% split guard and a 2% target. The brief proposed
   30 to 90 minutes, 0.6 to 1.0%, 0.8 to 1.0% and 0.8 to 1.5%. The owner decided this on 22 December
   after seeing the simulations. `cautious` kept the brief's ranges.

## 10. Limits

- With no entry edge, more than half of all races are expected to end at or below zero with either
  profile.
- Simulated fills assume a small fixed slippage and that one order fills $15,000 in BTC, ETH and SOL and
  $5,000 in XRP. Real fills are worse in a fast market.
- If the machine goes down, only the stops at the venue still work: no time stop, no target, no guard.
- The simulated history is mostly a falling market. The mirrored runs correct for that only in part.
