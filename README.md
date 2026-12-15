# Pump.fun 6h Free Paper Replay — Concentrated Momentum Compounder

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

- **Concentrated, near-fully deployed:** target 98% of equity invested
  across at most 16 concurrent lanes, per-mint cap the larger of 2.5
  lanes or 38% of equity. Thin dispersion caps the upside at noise;
  concentration plus compounding is the point, and idle cash is
  treated as the main failure mode.
- **Early momentum seeds:** a new lane opens at 0.8–72 SOL real
  reserve with at least 3 distinct buyers, 4+ trades, sell volume at
  most 46% of total (48% over the last 48 trades), reserve within 22%
  of its peak, creator selling under 25% of buy volume, and a tape
  alive within 250 slots. Candidates rank by buyers, buy share,
  recent-tape balance, reserve velocity against a ~50-slot anchor,
  a 0–40 SOL reserve sweet-spot band and trade count (total order,
  mint tie-break).
- **Big seed, deep pyramid:** seed is about 85% of a full lane
  (floored at 0.25 SOL, at most 22% of the coin's reserve). Adds of
  45%→130% of a lane follow strength (value at least 1.015x cost, or
  reserve up 4% since the last buy), at most 14 rungs, 8 slots apart;
  flat 30% dip-adds fire when a proven lane is down on cost but its
  reserve sits near peak with a buy-led recent tape. Every buy
  respects 97% of the per-reply reserve cap and free cash including
  tx fees.
- **Banks late and light, boundary harvest:** sell 25% at 2x cost,
  30% of the rest at 3.5x, 35% at 6x, 40% at 10x; 50% at 72 SOL
  reserve in profit; everything at 80 SOL reserve, ahead of curve
  completion. The multiple is allowed to happen before banking.
- **Fast loser and dead-money cuts:** full exit on a -38% value stop,
  a 26% reserve drawdown from peak while under 1.05x, creator dumping
  past 30% of buy volume, a 400-slot stall with a dead tape, or a
  900-slot dead-money lane still near breakeven with a weakening
  tape; partial exit on a shock sell of 8%+ of reserve while in
  profit, full exit when underwater; trailing exits bank 70% after a
  45% give-back from a 2x+ peak and everything after a 50% give-back
  from a 4x+ peak. Exits are sliced into up to 4 orders of at most
  max(0.25 SOL, 20% of reserve) each so one refusal cannot strand a
  position. Freed cash recycles into the next lane after a 60-slot
  cooldown.
- **Breadth by construction:** if fewer than 40 coins have traded,
  seed thresholds loosen in steps after 20% and 45% of the window
  (down to 2 buyers / 0.5 SOL), and seeding continues past the lane
  target while breadth is short or over 15% of equity sits idle, so
  mint count keeps climbing without a dust-probe tier burning fees.
- **Drawdown governor that only brakes deep:** full size through 32%
  equity drawdown, 60% size to 40%, 25% to 45%, no new risk past
  45%, flatten past 47.5% — inside the 50% limit while tolerating
  the 15–30% drawdowns concentrated deployment normally carries.
- **Window discipline:** slot-based over an estimated 54,000-slot
  window; seeding stops at 94%, adds at 96%, everything flattens to
  cash at 98% so gains are realised, not marked.
