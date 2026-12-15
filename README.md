# Pump.fun 6h Free Paper Replay — Dispersed Conviction Ladder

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
no randomness. Caps (`max_open_positions`, `max_orders_per_batch`,
per-order bps of real reserve) are read from the hello message at
runtime, never assumed.

## Strategy in numbers

- **Deploy, dispersed:** target 92% of equity invested across as many
  concurrent lanes as the caps allow (up to 28). Idle cash is treated
  as the main failure mode, not drawdown.
- **Proven real-buyer seeds:** a new lane opens only at 3–68 SOL real
  reserve with at least 6 distinct buyers, 8+ trades, sell volume at
  most 38% of total (42% over the last 48 trades), reserve within 14%
  of its peak, creator selling under 15% of buy volume, and a tape
  alive within 400 slots. Candidates rank by buyers, buy share,
  reserve depth and trade count (total order, mint tie-break).
- **Meaningful seed, progressive rungs:** seed is about 55% of a full
  lane (floored at ~0.17 SOL, at most 16% of the coin's reserve),
  never probation dust. Adds of 55%→110% of a lane follow strength
  (value at least 1.08x cost, or reserve up 12% since the last buy),
  at most 6 rungs, 25 slots apart, per-mint cap the larger of two
  lanes or 22% of equity. Every buy respects 97% of the per-reply
  reserve cap and free cash including tx fees.
- **Banks and boundary harvest:** sell 35% at 1.6x cost, 40% of the
  rest at 2.5x, 50% at 4x; 70% at 68 SOL reserve in profit; everything
  at 76 SOL reserve, ahead of curve completion.
- **Fast loser cuts:** full exit on a -28% value stop, an 18% reserve
  drawdown from peak while under 1.1x, a shock sell of 8%+ of reserve,
  creator dumping past 22% of buy volume, a 38% give-back from a 1.5x+
  peak, or a 650-slot stall with a dead tape. Exits are sliced into
  up to 4 orders of at most max(0.25 SOL, 15% of reserve) each so one
  refusal cannot strand a position. Freed cash recycles into the next
  lane after a 240-slot cooldown.
- **Breadth by construction:** seeds are at least 0.01 SOL many times
  over; if fewer than 24 coins have traded, thresholds loosen in steps
  after 20% and 45% of the window (down to 3 buyers / 1.5 SOL), so
  the >=20 coin round-trip rule is covered without a separate probe
  tier burning fees.
- **Drawdown governor that only brakes deep:** full size through 28%
  equity drawdown, half size to 38%, no new risk past 38%, flatten
  past 46% — inside the 50% limit while tolerating the 15–25%
  drawdowns broad deployment normally carries.
- **Window discipline:** slot-based over an estimated 54,000-slot
  window; seeding stops at 90%, adds at 93%, everything flattens to
  cash at 96.5% so gains are realised, not marked.
