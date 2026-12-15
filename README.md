# pump-dec13 chase5 — timid-plus

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Tienne0809/pump-dec13-entry/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Tienne0809/pump-dec13-entry/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A deterministic paper-replay bot for the pump.fun six-hour window. It reads
harness batches on stdin through the vendored shim and answers with orders;
no clock, no randomness, no network.

## Why this shape

On this replay (about 10 SOL start), three measured variants frame the design:

| Variant | Net | Fills | Mints | Max drawdown |
| --- | ---: | ---: | ---: | ---: |
| Timid quality gate | +0.147 SOL | 124 | 38 | 4.85% |
| Fee-aware middle | -0.226 SOL | 120 | 27 | 13.5% |
| Aggressive | -3.74 SOL | 519 | 75 | 48.9% |

The timid gate was the only measured positive, and fees were its biggest
drag (roughly 0.236 SOL implied). Chase5 therefore keeps that gate and risk
shape untouched and scales only deployment of the proven edge: larger seeds,
more pyramid rungs on confirmed winners, wider breadth, later window use,
and tighter buy slippage.

## Entry gate (unchanged from the measured positive)

A mint must clear every bar before a seed is considered:

- Real SOL reserve at least 3 SOL, tape alive within 400 slots
- At least 6 distinct buyers and 8 trades
- Sell share at most 38% overall and 40% on the recent tape
- Price at least 86% of its peak (no catching falling knives)
- Creator selling at most 15% of peak reserve

Survivors are scored by reserve velocity, buy-led tape, proximity to peak,
buyer breadth, and a 3-40 SOL reserve band. Past 38 seeded mints the score
bar rises instead of closing, so a late standout can still earn a lane.

## Sizing and exits

- 28 lanes, up to 96% of equity deployed, 26% per-mint cap, 0.015 SOL buffer
- Seed 80% of a lane, floor 0.22 SOL, capped at 20% of the mint's reserve
- Pyramid up to 10 rungs, at least 18 slots apart, only in profit and only
  on fresh strength (price +6% or reserve +10% since the last add); rung
  size 50-110% of a lane, scaling with the multiple. No dip-adds.
- Profit banks: 30% at 1.8x, 35% at 3x, 45% at 5x, 55% at 8x
- Graduation boundary: 60% banked at 70 SOL reserve, everything at 78 SOL
- Cuts: -26% stop, reserve drawdown of 18% while below 1.1x, creator dump
  past 22%, 600-slot stall, 450-slot dead tape, 90-slot re-entry cooldown
- Trailing: 65% banked on a 42% give-back from a 2x peak, full exit on a
  50% give-back from a 4x peak
- Drawdown governor: full size to 24%, 60% to 32%, 25% to 40%, no new risk
  past 40%, flatten at 44%
- Window: seeds to 93% of the six hours, adds to 95.5%, flatten at 97.5%
- Slippage caps: 1200 bps on buys, 1500 bps on sells

## Layout

- `main.ts` — entry point, hands the strategy to the vendor loop
- `strategy.ts` — tape tracking, gate, scoring, sizing, exits
- `vendor/makefun-bot.ts` — protocol shim (copied, not authored here)

Run: `node main.ts` and speak agent-fun/replay/v2 JSON lines on stdin.
