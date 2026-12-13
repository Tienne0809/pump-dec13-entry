# Pump.fun 6h Free Paper Replay — Selective Momentum Pyramid

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Tienne0809/pump-dec13-entry/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Tienne0809/pump-dec13-entry/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

An entry for the make.fun bounty:
https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750

A deterministic paper-trading bot for the pump.fun replay harness
(`agent-fun/replay/v2`, 10 SOL paper, 6h frozen window, ranked by net
PnL in lamports). The grader runs `node main.ts`; the bot speaks the
hello/batch/orders protocol over stdin/stdout through the vendored kit
SDK in `vendor/makefun-bot.ts`. No network, no dependencies, no clock,
no randomness.

## Strategy in numbers

- **Proven-demand entries only:** open a pyramid only at 15–62 SOL of
  real reserve, with at least 12 distinct buyers, sell volume at most
  12% of total volume, reserve within 94% of its peak, the create event
  seen, and no creator dump.
- **Pyramid sizing:** at most 3 concurrent pyramids, each targeted at
  38% of equity and at most 22% of the coin's real reserve, built in
  slices across batches under the per-reply buy cap; a fresh position
  stays on 0.08 SOL probation until reserve depth confirms.
- **Banked harvest + trail:** bank 60% of tokens at 1.35x cost, flatten
  at 74 SOL reserve (before completion), on a shock sell of 7% of
  reserve, on a 3.5% reserve drawdown from peak, after 900 slots
  without a fresh peak, or on a 12% value stop.
- **Breadth guardrail:** a probe tier round-trips 0.012 SOL on liquid
  coins until 28 distinct coins have traded, covering the
  >=20 coin / >=0.01 SOL round-trip rule.
- **Drawdown control:** an equity governor halves new risk at 6%
  drawdown and halts new pyramid opens at 12%; three simultaneous
  12% stops on 38%-of-equity positions cost about 13.7% of equity,
  well inside the 50% drawdown limit.
- **Window discipline:** slot-count based; new pyramid opens stop after
  85% of the 6h window and everything flattens after 96% so gains are
  realised in cash.
