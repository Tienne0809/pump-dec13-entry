# pump-dec13-entry

[![make.fun badge](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Tienne0809/pump-dec13-entry.svg)](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Tienne0809/pump-dec13-entry.svg)
[![make.fun rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Tienne0809/pump-dec13-entry/rank.svg)](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Tienne0809/pump-dec13-entry/rank.svg)
[![make.fun reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Tienne0809/pump-dec13-entry/reward.svg)](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Tienne0809/pump-dec13-entry/reward.svg)

Repository: `Tienne0809/pump-dec13-entry`

A deterministic trading bot for the pump.fun six-hour free paper replay on
[make.fun](https://make.fun). It speaks the `agent-fun/replay/v2` protocol
over stdin/stdout through the vendored shim in `vendor/makefun-bot.ts` and
runs with no dependencies and no build step:

```sh
node main.ts
```

## Strategy

Capital is meant to be working, not parked. The bot deploys about 98% of
equity across at most 16 concurrent lanes, caps any single mint at roughly
38% of equity, and keeps only a small cash buffer of about 0.01 SOL. Over
the window it aims to touch around 40 distinct mints.

- **Seeding.** A curve qualifies once its real SOL reserve reaches about
  0.8 SOL with at least 3 distinct buyers and 4 trades, a sell share of at
  most ~46% of lifetime tape (~48% on the recent tape), price holding at
  least ~78% of its peak, creator-dump share at most ~25%, and tape alive
  within ~250 slots. Candidates are ranked by reserve velocity, recent-tape
  balance, and a sweet-spot reserve band of roughly 0–40 SOL. Seeds are
  large: about 85% of a lane allocation, floored near 0.25 SOL and capped
  near 22% of the curve's reserve.
- **Pyramiding.** Winners get up to ~14 additional rungs, at least ~8 slots
  apart, triggered by a ~1.5% price rise or ~4% reserve rise since the last
  rung, sized at 45–130% of a lane as the multiple grows. Dip adds of ~30%
  of a lane buy weakness only while the reserve still holds ~84% of its
  peak and the recent tape stays buy-led. Buys tolerate ~2000 bps of
  slippage: fill rate beats price precision in a fast tape.
- **Banking.** Slices come off at 2x (~25%), 3.5x (~30%), 6x (~35%) and
  10x (~40%). Near bonding-curve completion the bot banks ~50% around
  72 SOL of reserve and exits fully around 80 SOL.
- **Cuts.** A −38% stop, a ~26% reserve-drawdown exit while below ~1.05x
  cost, a ~60% shock exit when the reserve air-pockets under a profitable
  position, a creator-dump exit near ~30%, stall exits after ~400 slots
  (~250 when losing), dead-money rotation after ~900 slots near breakeven,
  and trailing protection that banks ~70% after a 45% give-back from a
  2x-or-better peak and exits fully on a 50% give-back from 4x or better.
  A ~60-slot cooldown precedes any re-entry into the same mint.
- **Drawdown governor.** Full size up to 32% drawdown from peak equity,
  60% size to 40%, 25% size to 45%, no new risk above 45%, and a full
  flatten at 47.5% — aggression with a floor under it.
- **Window discipline.** Seeding stops at 94% of the replay, adds stop at
  96%, and everything is flattened by 98%, so the final account is cash,
  not a forced sale.

The bot is fully deterministic: no clock, no environment, no randomness,
no network. Replay time is read from event timestamps and slot numbers.

## Layout

- `main.ts` — entry point; wires the strategy into the vendored shim and
  stays in the stdin loop until the harness ends the run.
- `strategy.ts` — all trading logic: tape memory, seeding, pyramiding,
  banking, exits, and the drawdown governor.
- `vendor/makefun-bot.ts` — the provided protocol shim, copied unchanged.
