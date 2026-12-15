# Pump.fun 6h Paper Replay — Fee-Aware Momentum

[![Bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![Rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Tienne0809/pump-dec13-entry/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![Reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Tienne0809/pump-dec13-entry/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A deterministic bonding-curve bot for the six-hour pump.fun paper replay,
built around one measured lesson: on this replay, fees and averaging into
losers kill books faster than missed runners do. A timid book finished
slightly green with shallow drawdown; an aggressive book with dip-adds and
wide slippage bled several SOL, a large share of it pure transaction fees.
This entry sits between them — broad enough to catch runners, strict
enough that most fills are spent on tape that is already proving itself.

## How it trades

- **About 20 lanes, ~95% deployed.** Each lane is an equal slice of
  equity; no single mint may absorb more than ~30% of equity in buys, and
  a small cash buffer is always kept back for fees.
- **Quality-first seeds.** A fresh mint must already show at least ~2 SOL
  of real reserve, at least 5 distinct buyers and 6 trades, sell share at
  most ~40% overall and ~42% on recent tape, price at least ~82% of its
  peak, creator dumping at most ~20%, and tape alive within ~300 slots.
  Candidates are scored on reserve velocity, buy-led recent tape, a
  2–40 SOL sweet-spot band, and buyer breadth. Seeds are ~70% of a lane,
  floored near 0.2 SOL and capped near 18% of the mint's reserve. The
  breadth goal is ~45 mints; past it the gate tightens instead of letting
  the book spray into everything that moves.
- **Pyramids only into strength — never dip-adds.** Up to ~8 rungs per
  leg, at least ~15 slots apart, each requiring the reserve up ~8% or the
  price up ~5% since the last add and the position in profit. Rungs taper
  from ~90% of a lane down to ~40%. Banking a winner re-arms the ladder
  for the remainder. Losers are cut, never averaged.
- **Fee-aware execution.** Buys cap slippage near 1000 bps and sells near
  1500 bps; order flow is paced (few buys per batch, seeds spread over
  time), refused orders cool a mint down instead of being retried next
  slot, and dust-sized partial sells are folded into full exits.
- **Early banks.** Roughly 35% off at 1.6x, 40% at 2.5x, 50% at 4x, 60%
  at 7x; near the top of the curve, ~60% around 70 SOL of reserve and
  everything around 78 SOL, before completion. A trailing bank takes ~60%
  after a 40% give-back from at least 1.8x, and the rest after a 50%
  give-back from 3.5x or better.
- **Fast cuts.** Stop near −25%, exit if the reserve draws down ~20% from
  its held peak while barely in profit, exit on creator dumping past
  ~25%, and exit stalled positions after ~500 slots (350 when losing).
  Exited mints cool down for ~120 slots.
- **Drawdown governor.** Full size to 20% drawdown, 60% size to 28%, 25%
  to 34%, no new risk beyond that, and a full flatten at 38% — well
  before the 50% constraint cap. After a flatten the book sits out, then
  may resume small; a second flatten at 45% ends new risk.
- **Window discipline.** Seeds stop at ~92% of the six-hour window, adds
  at ~95%, and the book is flat by ~97.5%.

Equity for the governor is marked at what positions would actually
realise selling into their curves, not at flattering spot prices.

## Running it

The bot speaks the vendored replay protocol over stdin/stdout:

```sh
node main.ts
```

`main.ts` hands the strategy in `strategy.ts` to `vendor/makefun-bot.ts`,
which owns the wire loop. There are no dependencies and no build step;
Node's type stripping runs the TypeScript directly. The strategy is fully
deterministic — no clock, no randomness, no network — so repeated runs on
the same replay produce identical order logs.
