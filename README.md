# Pump.fun 6h paper replay — dispersed ladder (chase6)

[![Bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![Rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Tienne0809/pump-dec13-entry/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![Reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Tienne0809/pump-dec13-entry/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A deterministic trading bot for the make.fun Pump.fun 6-hour free paper
replay. It speaks the `agent-fun/replay/v2` protocol over stdin/stdout via
the vendored shim in `vendor/makefun-bot.ts`; all decisions live in
`strategy.ts`. No clock, no randomness, no network — the same replay always
produces the same orders.

## Design

Fidelity over novelty: this keeps the measured-positive dispersed-ladder
shape and scales seed size only modestly.

- **Lanes:** at most 28 concurrent mints, 94% of equity deployable, 24%
  per-mint cost cap, 0.02 SOL cash buffer. Lane budget is deployable equity
  over 22 effective lanes, so a seed (70% of a lane, 0.2 SOL floor, capped
  at 18% of real reserve) is about 0.30 SOL at 10 SOL equity.
- **Entry gate:** fresh tape only (≤400 slots), real reserve ≥3 SOL, ≥6
  distinct buyers, ≥8 trades, sell share ≤38% of volume, price within 86%
  of its peak, and a creator-dump veto above 15% of buy volume.
- **Anti-starvation:** no seed pacing, no score bar that rises with breadth,
  no per-batch seed cap below the harness cap. Whenever the gate passes and
  a lane plus cash are free, a seed is sent. Score only ranks candidates
  when there are more of them than free lanes. The 40-mint breadth target
  never tightens the gate.
- **Pyramid:** up to 8 profit-only rungs per mint, ≥20 slots apart,
  triggered by price +7% or reserve +11% since the last add, sized 55–110%
  of a lane. Never adds into a dip.
- **Banks:** sell 35% at 1.6x, 40% at 2.5x, 50% at 4x, 55% at 7x; sell 70%
  at 68 SOL reserve and everything at 76 SOL.
- **Exits:** −28% stop; reserve 18% under its peak while below 1.1x;
  creator dump above 22%; stall (≥650 slots held, no new peak for 500,
  below 1.6x); trailing — 65% out on a 40% give-back from a ≥1.8x peak,
  fully out on a 50% give-back from a ≥3.5x peak. 90-slot cooldown before
  re-entry through the same gate.
- **Governor:** full size to 28% equity drawdown, 60% to 38%, 25% to 43%,
  no new risk beyond 43%, flatten at 46%.
- **Window:** seed until 91% of the ~54,000-slot replay, add until 94%,
  flatten from 97%. Slippage cap 1500 bps on buys and sells.

## Run

```sh
node main.ts
```

Reads harness JSON lines on stdin, writes one reply line per batch on
stdout. Node 22 strips the TypeScript types; there are no dependencies and
no build step.
