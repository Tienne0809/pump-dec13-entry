// Fee-aware, quality-first momentum strategy for a six-hour pump.fun
// paper replay on bonding curves.
//
// Design lessons baked in, from measured runs on this same replay:
//   * A timid book (many lanes, strict seed gate, early banks) finished
//     slightly green with shallow drawdown but left the runners underfed.
//   * An aggressive book (loose gate, dip-adds, wide slippage, late banks)
//     bled out through transaction fees and averaging into losers: many
//     fills, most of them churn, and a drawdown near the hard cap.
//   * The top of the board ran 41-67 mints with 14-29% drawdown: broad
//     enough to catch runners, concentrated enough to matter.
//
// So this book sits in the middle: about twenty lanes, a seed gate that
// demands real, buy-led, still-alive tape, pyramids only into strength
// (never a dip-add), banks taken early and often, tight-ish slippage so
// fills are cheap, and a drawdown governor that shrinks size long before
// the 50% constraint cap is in sight.
//
// Everything is deterministic: no clock, no randomness, no network. All
// decisions derive from the batches the harness delivers, in order, with
// mint-string tie-breaks wherever a sort could otherwise be ambiguous.

import type {
  Batch,
  Bot,
  BotState,
  OrderInput,
} from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ tuning

const SOL = 1_000_000_000; // lamports per SOL, as a float for sizing maths

/** Six hours of Solana slots at the 400ms target slot time. */
const WINDOW_SLOTS = 54_000;
const SEED_UNTIL = 0.92; // fraction of the window; no fresh mints after
const ADD_UNTIL = 0.95; // no pyramid adds after
const FLATTEN_AT = 0.975; // everything sold by here, whatever it looks like

const LANES = 20; // concurrent positions we are willing to carry
const DEPLOY_SHARE = 0.95; // share of equity that may sit in positions
const PER_MINT_CAP = 0.3; // share of equity one mint may absorb in buys
const CASH_BUFFER_SOL = 0.02; // lamports kept back for fees and dust

const BUY_SLIPPAGE_BPS = 1_000;
const SELL_SLIPPAGE_BPS = 1_500;

// Seed quality gate. Stricter than the aggressive book that bled fees,
// looser than the timid book that starved: the tape must already prove
// that strangers are buying, recently, and mostly in one direction.
const SEED_MIN_RESERVE_SOL = 2;
const SEED_MAX_RESERVE_SOL = 60; // past here the boundary exit is too close
const SEED_MIN_BUYERS = 5;
const SEED_MIN_TRADES = 6;
const SEED_MAX_SELL_SHARE = 0.4;
const SEED_MAX_RECENT_SELL_SHARE = 0.42;
const SEED_MIN_PRICE_VS_PEAK = 0.82;
const SEED_MAX_CREATOR_DUMP = 0.2;
const SEED_TAPE_ALIVE_SLOTS = 300;
const SEED_LANE_SHARE = 0.7;
const SEED_FLOOR_SOL = 0.2;
const SEED_MAX_RESERVE_SHARE = 0.18;
const SEED_MIN_FILL_SOL = 0.07; // below this, fees eat the trade alive
const BREADTH_GOAL = 45; // distinct mints; past it the gate tightens
const BREADTH_HARD_STOP = 60;

// Pyramid: strength only. A rung needs the reserve or the price to have
// climbed since the last add, the position in profit, and room under the
// per-mint cap. Losers are cut, never averaged.
const MAX_RUNGS_PER_LEG = 8;
const MAX_ADDS_PER_MINT = 18;
const RUNG_MIN_GAP_SLOTS = 15;
const RUNG_RESERVE_RISE = 0.08;
const RUNG_PRICE_RISE = 0.05;
const RUNG_MIN_MULTIPLE = 1.03;
const RUNG_MAX_RESERVE_SOL = 65;

// Exits. Banks are early because bonding-curve runners round-trip fast;
// the boundary levels sit just under where curves complete and migrate.
const BANK_LEVELS: ReadonlyArray<readonly [number, number]> = [
  [1.6, 0.35],
  [2.5, 0.4],
  [4, 0.5],
  [7, 0.6],
];
const BOUNDARY_BANK_RESERVE_SOL = 70;
const BOUNDARY_BANK_SHARE = 0.6;
const BOUNDARY_EXIT_RESERVE_SOL = 78;
const STOP_MULTIPLE = 0.75; // -25% from average entry, fees included
const RESERVE_DD_EXIT = 0.2; // reserve fell this far from its held peak...
const RESERVE_DD_MAX_MULTIPLE = 1.1; // ...while we are barely in profit
const CREATOR_DUMP_EXIT = 0.25;
const STALL_SLOTS = 500;
const STALL_SLOTS_LOSING = 350;
const DEAD_WINNER_SLOTS = 900; // no fresh reserve peak for this long: leave
const COOLDOWN_SLOTS = 120;

// Drawdown governor. Full size while the book is healthy, then step down
// hard; flatten well before the 50% constraint cap, because a book that
// is down 38% has already told us the tape is against it.
const GOV_FULL_DD = 0.2;
const GOV_MID_DD = 0.28;
const GOV_MID_SIZE = 0.6;
const GOV_LOW_DD = 0.34;
const GOV_LOW_SIZE = 0.25;
const GOV_FLATTEN_DD = 0.38;
const GOV_SECOND_FLATTEN_DD = 0.45;
const GOV_RESUME_AFTER_SLOTS = 1_500;
const GOV_RESUME_SIZE = 0.25;

// Pacing. Fees killed the aggressive book, so order flow is rationed:
// few buys per batch, seeds spread over time instead of filling every
// lane from the first burst of launches.
const MAX_BUYS_PER_BATCH = 3;
const MAX_SEEDS_PER_BATCH = 2;
const SEED_PACE_SLOTS = 20;
const EXCEPTIONAL_SCORE = 0.8; // may ignore the seed pace
const REJECT_COOLDOWN_SLOTS = 40;

// ------------------------------------------------------------------ records

interface TapePrint {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
}

interface ReserveSample {
  slot: number;
  reserveSol: number;
}

/** Everything we remember about one mint's tape, held or not. */
interface MintWatch {
  mint: string;
  creator: string | null;
  trades: number;
  buyers: Set<string>;
  buySol: number;
  sellSol: number;
  creatorBuySol: number;
  creatorSellSol: number;
  peakPrice: number;
  lastTradeSlot: number;
  firstTradeSlot: number;
  recent: TapePrint[]; // last prints, oldest first, capped
  samples: ReserveSample[]; // sparse reserve history for velocity
}

/** Bookkeeping for a position we opened (or are opening). */
interface Leg {
  mint: string;
  openedSlot: number;
  lastAddSlot: number;
  lastAddReserveSol: number;
  lastAddPrice: number;
  entryReserveSol: number;
  peakReserveSol: number;
  peakReserveSlot: number;
  peakMultiple: number;
  rungsThisLeg: number;
  totalAdds: number;
  banksTaken: Set<number>; // indexes into BANK_LEVELS
  boundaryBanked: boolean;
  trailingBanked: boolean;
  seedPending: boolean;
  // Bank levels claimed by a sell still in flight: committed only when
  // that sell fills, rolled back if it is refused, so a failed bank
  // can be retried instead of being silently spent.
  pendingBankLevels: number[];
  pendingBoundaryBank: boolean;
  pendingTrailingBank: boolean;
}

interface Candidate {
  mint: string;
  score: number;
  reserveSol: number;
}

// ------------------------------------------------------------------ helpers

function clamp01(x: number): number {
  if (!Number.isFinite(x)) return 0;
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

/** Spot price in SOL per token from virtual reserves; 0 when unknown. */
function spotPrice(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve) return 0;
  const vt = Number(curve.virtual_token_reserves);
  const vq = Number(curve.virtual_quote_reserves);
  if (vt <= 0 || vq <= 0) return 0;
  return vq / vt;
}

function reserveSol(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve) return 0;
  return Number(curve.real_quote_reserves) / SOL;
}

/**
 * What a position would actually realise selling into the curve now,
 * ignoring fees: the constant-product proceeds, not the spot mark. Spot
 * marks flatter equity on thin curves; the governor deserves the truth.
 */
function realisableSol(state: BotState, mint: string, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (!curve || tokens <= 0n) return 0;
  const vt = Number(curve.virtual_token_reserves);
  const vq = Number(curve.virtual_quote_reserves);
  const held = Number(tokens);
  if (vt <= 0 || vq <= 0 || held <= 0) return 0;
  return (vq * held) / (vt + held) / SOL;
}

/** Spot multiple versus average entry cost (fees already inside cost). */
function spotMultiple(state: BotState, mint: string): number {
  const holding = state.positions.get(mint);
  if (!holding || holding.token_amount <= 0n || holding.cost_lamports <= 0n) {
    return 0;
  }
  const price = spotPrice(state, mint);
  if (price <= 0) return 0;
  const entryPrice =
    Number(holding.cost_lamports) / Number(holding.token_amount);
  if (entryPrice <= 0) return 0;
  return price / entryPrice;
}

/**
 * How much of the creator's own buying has come back out as creator
 * sells. Denominator floored at 1 SOL so a creator who bought dust and
 * sold dust does not read as a total dump.
 */
function creatorDumpShare(watch: MintWatch): number {
  const base = Math.max(watch.creatorBuySol, 1);
  return watch.creatorSellSol / base;
}

function sellShare(buySol: number, sellSol: number): number {
  const total = buySol + sellSol;
  return total <= 0 ? 0 : sellSol / total;
}

// ------------------------------------------------------------------ strategy

class FeeAwareMomentum implements Bot {
  private watches = new Map<string, MintWatch>();
  private legs = new Map<string, Leg>();
  private cooldownUntil = new Map<string, number>();
  private seededMints = new Set<string>();
  private firstSlot: number | null = null;
  private peakEquitySol = 0;
  private lastSeedSlot = -1_000_000;
  private lastSeedScanSlot = -1_000_000;
  private governorFlattenedAt: number | null = null;
  private governorFlattening = false;
  private governorFlattens = 0;
  private lastPruneSlot = 0;

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (this.firstSlot === null) this.firstSlot = slot;
    this.ingest(state, batch);
    this.reconcileLegs(state, slot);
    this.pruneWatches(state, slot);

    const equity = this.equitySol(state);
    if (equity > this.peakEquitySol) this.peakEquitySol = equity;
    const drawdown =
      this.peakEquitySol > 0 ? 1 - equity / this.peakEquitySol : 0;
    const elapsed = (slot - this.firstSlot) / WINDOW_SLOTS;

    const orderCap = Math.max(0, state.hello.caps.max_orders_per_batch);
    const orders: OrderInput[] = [];
    const busy = this.pendingMints(state);

    // Flatten triggers outrank everything: end of window, or the
    // governor calling time on a book that is bleeding.
    const flattenReason = this.flattenReason(state, elapsed, drawdown, slot);
    if (flattenReason !== null) {
      return this.flattenOrders(state, busy, orderCap);
    }

    // 1) Exits and banks first: they free lanes and cash, and a cut
    //    delayed by a batch of buys is a cut at a worse price.
    for (const mint of this.heldByValueDesc(state)) {
      if (orders.length >= orderCap) break;
      if (busy.has(mint)) continue;
      const sell = this.exitOrder(state, mint, slot);
      if (sell) {
        orders.push(sell);
        busy.add(mint);
      }
    }

    // 2) Buys: pyramids into proven strength ahead of fresh seeds,
    //    because a runner already in the book is a known quantity.
    const sizeScale = this.governorScale(drawdown, slot);
    if (sizeScale > 0 && elapsed < ADD_UNTIL) {
      let buys = 0;
      let seeds = 0;
      const budget = this.buyBudgetSol(state, equity);
      let spent = 0;

      const adds = this.pyramidCandidates(state, slot, busy);
      for (const cand of adds) {
        if (buys >= MAX_BUYS_PER_BATCH || orders.length >= orderCap) break;
        const order = this.pyramidOrder(
          state, cand, equity, sizeScale, budget - spent,
        );
        if (!order) continue;
        orders.push(order.input);
        spent += order.sol;
        busy.add(cand.mint);
        buys += 1;
      }

      if (elapsed < SEED_UNTIL) {
        const fresh = this.seedCandidates(state, slot, busy);
        const laneCap = Math.min(LANES, state.hello.caps.max_open_positions);
        for (const cand of fresh) {
          if (buys >= MAX_BUYS_PER_BATCH || orders.length >= orderCap) break;
          if (seeds >= MAX_SEEDS_PER_BATCH) break;
          // Orders sent this batch are not in state.pending yet, so
          // count them here or the lane cap can be overshot by a seed.
          if (state.committedPositionCount() + seeds >= laneCap) break;
          const paced =
            slot - this.lastSeedSlot < SEED_PACE_SLOTS &&
            cand.score < EXCEPTIONAL_SCORE;
          if (paced) break;
          const order = this.seedOrder(
            state, cand, equity, sizeScale, budget - spent,
          );
          if (!order) continue;
          orders.push(order.input);
          spent += order.sol;
          busy.add(cand.mint);
          buys += 1;
          seeds += 1;
          this.lastSeedSlot = slot;
          this.seededMints.add(cand.mint);
          this.openLeg(cand, slot, state);
        }
      }
    }

    return orders;
  }

  // ------------------------------------------------------------ ingestion

  /** Fold this batch's events and fills into our own tape memory. */
  private ingest(state: BotState, batch: Batch): void {
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        const watch = this.watchFor(event.mint, event.slot);
        watch.creator = event.creator;
      } else if (event.event === 'TradeEvent') {
        const watch = this.watchFor(event.mint, event.slot);
        if (watch.creator === null) watch.creator = event.creator;
        const sol = Number(BigInt(event.quote_amount)) / SOL;
        watch.trades += 1;
        watch.lastTradeSlot = event.slot;
        if (event.is_buy) {
          watch.buySol += sol;
          watch.buyers.add(event.user);
          if (event.user === watch.creator) watch.creatorBuySol += sol;
        } else {
          watch.sellSol += sol;
          if (event.user === watch.creator) watch.creatorSellSol += sol;
        }
        watch.recent.push({
          slot: event.slot,
          isBuy: event.is_buy,
          sol,
          user: event.user,
        });
        if (watch.recent.length > 24) watch.recent.shift();
        const price = spotPrice(state, event.mint);
        if (price > watch.peakPrice) watch.peakPrice = price;
        const reserve = reserveSol(state, event.mint);
        const last = watch.samples[watch.samples.length - 1];
        if (!last || event.slot - last.slot >= 50) {
          watch.samples.push({ slot: event.slot, reserveSol: reserve });
          if (watch.samples.length > 12) watch.samples.shift();
        }
      }
    }

    for (const fill of batch.fills) {
      if (fill.status !== 'filled') {
        if (fill.side === 'sell') {
          const leg = this.legs.get(fill.mint);
          if (leg) {
            leg.pendingBankLevels = [];
            leg.pendingBoundaryBank = false;
            leg.pendingTrailingBank = false;
          }
        }
        // A refused or failed buy is information, not a reason to retry
        // next slot and pay again: cool the mint down.
        if (fill.side === 'buy' && !fill.client_id.startsWith('_')) {
          const until = batch.slot + REJECT_COOLDOWN_SLOTS;
          const prior = this.cooldownUntil.get(fill.mint) ?? 0;
          if (until > prior) this.cooldownUntil.set(fill.mint, until);
          const leg = this.legs.get(fill.mint);
          if (leg && leg.seedPending && !state.positions.has(fill.mint)) {
            this.legs.delete(fill.mint);
            this.seededMints.delete(fill.mint);
          }
        }
        continue;
      }
      const leg = this.legs.get(fill.mint);
      if (fill.side === 'buy' && leg) {
        leg.seedPending = false;
        leg.lastAddSlot = fill.slot;
        leg.lastAddReserveSol = reserveSol(state, fill.mint);
        leg.lastAddPrice = spotPrice(state, fill.mint);
      }
      if (fill.side === 'sell' && leg) {
        for (const level of leg.pendingBankLevels) leg.banksTaken.add(level);
        if (leg.pendingBoundaryBank) leg.boundaryBanked = true;
        if (leg.pendingTrailingBank) leg.trailingBanked = true;
        leg.pendingBankLevels = [];
        leg.pendingBoundaryBank = false;
        leg.pendingTrailingBank = false;
        // Banking a winner re-arms the rung ladder for the remainder:
        // the position proved itself, so it may be fed again on the
        // next leg up, still only into strength.
        if (state.positions.has(fill.mint)) {
          leg.rungsThisLeg = 0;
        }
      }
    }
  }

  private watchFor(mint: string, slot: number): MintWatch {
    let watch = this.watches.get(mint);
    if (!watch) {
      watch = {
        mint,
        creator: null,
        trades: 0,
        buyers: new Set<string>(),
        buySol: 0,
        sellSol: 0,
        creatorBuySol: 0,
        creatorSellSol: 0,
        peakPrice: 0,
        lastTradeSlot: slot,
        firstTradeSlot: slot,
        recent: [],
        samples: [],
      };
      this.watches.set(mint, watch);
    }
    return watch;
  }

  /** Drop tape memory for mints that went quiet and are not held. */
  private pruneWatches(state: BotState, slot: number): void {
    if (slot - this.lastPruneSlot < 1_000) return;
    this.lastPruneSlot = slot;
    for (const [mint, watch] of this.watches) {
      if (state.positions.has(mint) || this.legs.has(mint)) continue;
      if (slot - watch.lastTradeSlot > 5_000) this.watches.delete(mint);
    }
    for (const [mint, until] of this.cooldownUntil) {
      if (until < slot - 1_000) this.cooldownUntil.delete(mint);
    }
  }

  /**
   * Keep leg bookkeeping honest against the account: legs whose position
   * vanished (full exit filled, curve completed, harness close) start
   * their cooldown and are forgotten; held positions without a leg
   * (should not happen, but cheap to cover) get a fresh one.
   */
  private reconcileLegs(state: BotState, slot: number): void {
    const pendingBuys = new Set<string>();
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'buy') pendingBuys.add(pending.order.mint);
    }
    for (const [mint, leg] of this.legs) {
      const held = state.positions.has(mint);
      if (!held && !pendingBuys.has(mint) && slot - leg.openedSlot > 5) {
        this.legs.delete(mint);
        const until = slot + COOLDOWN_SLOTS;
        const prior = this.cooldownUntil.get(mint) ?? 0;
        if (until > prior) this.cooldownUntil.set(mint, until);
      }
    }
    for (const mint of state.positions.keys()) {
      if (!this.legs.has(mint)) {
        this.openLeg(
          { mint, score: 0, reserveSol: reserveSol(state, mint) },
          slot,
          state,
        );
        const leg = this.legs.get(mint);
        if (leg) leg.seedPending = false;
      }
      const leg = this.legs.get(mint);
      if (!leg) continue;
      const reserve = reserveSol(state, mint);
      if (reserve > leg.peakReserveSol) {
        leg.peakReserveSol = reserve;
        leg.peakReserveSlot = slot;
      }
      const multiple = spotMultiple(state, mint);
      if (multiple > leg.peakMultiple) leg.peakMultiple = multiple;
    }
  }

  private openLeg(cand: Candidate, slot: number, state: BotState): void {
    if (this.legs.has(cand.mint)) return;
    this.legs.set(cand.mint, {
      mint: cand.mint,
      openedSlot: slot,
      lastAddSlot: slot,
      lastAddReserveSol: cand.reserveSol,
      lastAddPrice: spotPrice(state, cand.mint),
      entryReserveSol: cand.reserveSol,
      peakReserveSol: cand.reserveSol,
      peakReserveSlot: slot,
      peakMultiple: 1,
      rungsThisLeg: 0,
      totalAdds: 0,
      banksTaken: new Set<number>(),
      boundaryBanked: false,
      trailingBanked: false,
      seedPending: true,
      pendingBankLevels: [],
      pendingBoundaryBank: false,
      pendingTrailingBank: false,
    });
  }

  // ------------------------------------------------------------ accounting

  private equitySol(state: BotState): number {
    let equity = Number(state.cash) / SOL;
    for (const [mint, holding] of state.positions) {
      equity += realisableSol(state, mint, holding.token_amount);
    }
    return equity;
  }

  private positionsValueSol(state: BotState): number {
    let value = 0;
    for (const [mint, holding] of state.positions) {
      value += realisableSol(state, mint, holding.token_amount);
    }
    return value;
  }

  private pendingBuySol(state: BotState, mint?: string): number {
    let total = 0;
    for (const pending of state.pending.values()) {
      if (pending.order.side !== 'buy') continue;
      if (mint !== undefined && pending.order.mint !== mint) continue;
      total += Number(BigInt(pending.order.quote_lamports)) / SOL;
    }
    return total;
  }

  private pendingMints(state: BotState): Set<string> {
    const busy = new Set<string>();
    for (const pending of state.pending.values()) busy.add(pending.order.mint);
    return busy;
  }

  /**
   * How much more SOL may go into positions this batch: the deploy share
   * of equity, minus what is already in or on its way, and never more
   * than free cash above the buffer.
   */
  private buyBudgetSol(state: BotState, equity: number): number {
    const deployRoom =
      DEPLOY_SHARE * equity -
      this.positionsValueSol(state) -
      this.pendingBuySol(state);
    const txFee = Number(state.txFeeLamports()) / SOL;
    const cashRoom =
      Number(state.freeCashLamports()) / SOL - CASH_BUFFER_SOL - txFee;
    return Math.max(0, Math.min(deployRoom, cashRoom));
  }

  private heldByValueDesc(state: BotState): string[] {
    const held = [...state.positions.entries()].map(([mint, holding]) => ({
      mint,
      value: realisableSol(state, mint, holding.token_amount),
    }));
    held.sort((a, b) =>
      b.value - a.value || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0),
    );
    return held.map((h) => h.mint);
  }

  // ------------------------------------------------------------ governor

  private flattenReason(
    state: BotState,
    elapsed: number,
    drawdown: number,
    slot: number,
  ): string | null {
    if (elapsed >= FLATTEN_AT) return 'window';
    // An active flatten episode runs until the book is actually flat,
    // whatever drawdown does meanwhile; only then does the sit-out
    // clock (in governorScale) take over. Without the episode flag,
    // drawdown alone would either re-trigger flatten forever after
    // the book is flat, or stop it half-done when the threshold for
    // a second episode is higher than the first.
    if (this.governorFlattening) {
      if (state.positions.size === 0) {
        this.governorFlattening = false;
        return null;
      }
      return 'governor';
    }
    const threshold =
      this.governorFlattens === 0 ? GOV_FLATTEN_DD : GOV_SECOND_FLATTEN_DD;
    if (drawdown >= threshold && state.positions.size > 0) {
      this.governorFlattenedAt = slot;
      this.governorFlattening = true;
      this.governorFlattens += 1;
      return 'governor';
    }
    return null;
  }

  /**
   * Size multiplier from drawdown. After a governor flatten the book
   * sits out, then may re-enter small; a second flatten is final in
   * practice because the resume size cannot dig out of 45% quickly and
   * the window flatten will close whatever remains.
   */
  private governorScale(drawdown: number, slot: number): number {
    if (this.governorFlattenedAt !== null) {
      if (slot - this.governorFlattenedAt < GOV_RESUME_AFTER_SLOTS) return 0;
      if (this.governorFlattens >= 2) return 0;
      if (drawdown <= GOV_FULL_DD) return 1; // genuinely recovered
      return GOV_RESUME_SIZE;
    }
    if (drawdown <= GOV_FULL_DD) return 1;
    if (drawdown <= GOV_MID_DD) return GOV_MID_SIZE;
    if (drawdown <= GOV_LOW_DD) return GOV_LOW_SIZE;
    return 0;
  }

  private flattenOrders(
    state: BotState,
    busy: Set<string>,
    orderCap: number,
  ): OrderInput[] {
    const orders: OrderInput[] = [];
    for (const mint of this.heldByValueDesc(state)) {
      if (orders.length >= orderCap) break;
      if (busy.has(mint)) continue;
      const holding = state.positions.get(mint);
      if (!holding || holding.token_amount <= 0n) continue;
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }
    return orders;
  }

  // ------------------------------------------------------------ exits

  /**
   * The one sell (if any) this position owes this batch. Full exits are
   * checked before partial banks so a position that is both stopping
   * out and crossing a bank level leaves entirely, once, paying one fee.
   */
  private exitOrder(
    state: BotState,
    mint: string,
    slot: number,
  ): OrderInput | null {
    const holding = state.positions.get(mint);
    const leg = this.legs.get(mint);
    const watch = this.watches.get(mint);
    if (!holding || holding.token_amount <= 0n || !leg) return null;
    const curve = state.curves.get(mint);
    if (curve?.complete) return null;

    const multiple = spotMultiple(state, mint);
    const reserve = reserveSol(state, mint);
    const value = realisableSol(state, mint, holding.token_amount);
    const age = slot - leg.lastAddSlot;

    let sellShareOfPosition: number | null = null;

    // Full exits.
    if (reserve >= BOUNDARY_EXIT_RESERVE_SOL) {
      sellShareOfPosition = 1;
    } else if (multiple > 0 && multiple <= STOP_MULTIPLE) {
      sellShareOfPosition = 1;
    } else if (watch && creatorDumpShare(watch) >= CREATOR_DUMP_EXIT) {
      sellShareOfPosition = 1;
    } else if (
      leg.peakMultiple >= 3.5 &&
      multiple > 0 &&
      multiple <= leg.peakMultiple * 0.5
    ) {
      // A big runner gave back half its peak multiple: take the rest.
      sellShareOfPosition = 1;
    } else if (
      leg.peakReserveSol > 0 &&
      reserve <= leg.peakReserveSol * (1 - RESERVE_DD_EXIT) &&
      multiple > 0 &&
      multiple < RESERVE_DD_MAX_MULTIPLE
    ) {
      sellShareOfPosition = 1;
    } else if (this.isStalled(leg, multiple, reserve, slot, age)) {
      sellShareOfPosition = 1;
    }

    // Partial banks, largest newly-earned share wins, one fee total.
    // Levels are claimed tentatively here and committed in ingest only
    // when the sell actually fills.
    let claimedLevels: number[] = [];
    let claimedBoundary = false;
    let claimedTrailing = false;
    if (sellShareOfPosition === null) {
      let share = 0;
      if (reserve >= BOUNDARY_BANK_RESERVE_SOL && !leg.boundaryBanked) {
        share = Math.max(share, BOUNDARY_BANK_SHARE);
        claimedBoundary = true;
      }
      for (let i = 0; i < BANK_LEVELS.length; i += 1) {
        const [level, levelShare] = BANK_LEVELS[i];
        if (multiple >= level && !leg.banksTaken.has(i)) {
          share = Math.max(share, levelShare);
          claimedLevels.push(i);
        }
      }
      if (
        leg.peakMultiple >= 1.8 &&
        multiple > 0 &&
        multiple <= leg.peakMultiple * 0.6 &&
        !leg.trailingBanked
      ) {
        share = Math.max(share, 0.6);
        claimedTrailing = true;
      }
      if (share > 0) sellShareOfPosition = share;
    }

    if (sellShareOfPosition === null) return null;

    // Dust discipline: a partial that leaves (or moves) pennies costs a
    // fee to no purpose, so fold it into a full exit instead.
    if (sellShareOfPosition < 1) {
      const moving = value * sellShareOfPosition;
      const leaving = value - moving;
      if (moving < 0.02) return null;
      if (leaving < 0.03) sellShareOfPosition = 1;
    }

    const tokens =
      sellShareOfPosition >= 1
        ? holding.token_amount
        : (holding.token_amount *
            BigInt(Math.round(sellShareOfPosition * 10_000))) /
          10_000n;
    if (tokens <= 0n) return null;
    leg.pendingBankLevels = claimedLevels;
    leg.pendingBoundaryBank = claimedBoundary;
    leg.pendingTrailingBank = claimedTrailing;
    return {
      side: 'sell',
      mint,
      token_amount: tokens,
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    };
  }

  private isStalled(
    leg: Leg,
    multiple: number,
    reserve: number,
    slot: number,
    ageSinceAdd: number,
  ): boolean {
    // A winner that has made no fresh reserve peak for a long stretch
    // is dead capital, whatever its multiple says.
    if (
      leg.peakMultiple >= 1.6 &&
      slot - leg.peakReserveSlot >= DEAD_WINNER_SLOTS
    ) {
      return true;
    }
    const limit =
      multiple > 0 && multiple < 1 ? STALL_SLOTS_LOSING : STALL_SLOTS;
    if (ageSinceAdd < limit) return false;
    if (leg.peakMultiple >= 1.6) return false;
    // Still climbing the reserve ladder is not a stall.
    if (reserve > leg.entryReserveSol * 1.15 && multiple >= 1) return false;
    return true;
  }

  // ------------------------------------------------------------ seeds

  /**
   * Score a mint's tape for seeding. Reserve velocity says money is
   * arriving, buy-led recent tape says it is arriving in one direction,
   * and the sweet-spot band prefers curves big enough to absorb us but
   * small enough to still multiply.
   */
  private seedScore(watch: MintWatch, reserve: number, slot: number): number {
    // Sweet spot: peak near 9 SOL of reserve, fading to the band edges.
    let sweet = 0;
    if (reserve >= 2 && reserve <= 40) {
      const dist = Math.abs(Math.log(reserve / 9)) / Math.log(40 / 9);
      sweet = clamp01(1 - dist);
    } else if (reserve > 40) {
      sweet = clamp01(1 - (reserve - 40) / 40);
    }

    // Velocity: reserve growth against the oldest sample we still hold.
    let velocity = 0;
    const oldest = watch.samples[0];
    if (oldest && slot - oldest.slot >= 50) {
      const growth =
        (reserve - oldest.reserveSol) / Math.max(oldest.reserveSol, 1);
      const perHundredSlots = growth / ((slot - oldest.slot) / 100);
      velocity = clamp01(perHundredSlots / 0.6);
    }

    // Recent tape direction, by SOL volume over the last prints.
    let recentBuy = 0;
    let recentSell = 0;
    for (const print of watch.recent) {
      if (slot - print.slot > SEED_TAPE_ALIVE_SLOTS) continue;
      if (print.isBuy) recentBuy += print.sol;
      else recentSell += print.sol;
    }
    const recentTotal = recentBuy + recentSell;
    const buyLed = recentTotal > 0 ? recentBuy / recentTotal : 0;

    const breadth = clamp01(watch.buyers.size / 12);
    return (
      0.35 * velocity + 0.3 * buyLed + 0.2 * sweet + 0.15 * breadth
    );
  }

  private seedCandidates(
    state: BotState,
    slot: number,
    busy: Set<string>,
  ): Candidate[] {
    const laneCap = Math.min(LANES, state.hello.caps.max_open_positions);
    if (state.committedPositionCount() >= laneCap) return [];
    if (this.seededMints.size >= BREADTH_HARD_STOP) return [];
    // Scanning every watched mint on every batch is the one cost that
    // grows with the universe; five slots of seed latency is nothing
    // next to a 300-slot tape-alive window.
    if (slot - this.lastSeedScanSlot < 5) return [];
    this.lastSeedScanSlot = slot;

    const open = state.committedPositionCount();
    // The fuller the book, the better a fresh mint must look to take a
    // lane; past the breadth goal, only clear quality gets in.
    let minScore = 0.45;
    if (open >= 15) minScore = 0.6;
    if (open >= 18) minScore = 0.72;
    if (this.seededMints.size >= BREADTH_GOAL) {
      minScore = Math.max(minScore, 0.68);
    }
    const minReserve =
      this.seededMints.size >= BREADTH_GOAL ? 4 : SEED_MIN_RESERVE_SOL;
    const minBuyers =
      this.seededMints.size >= BREADTH_GOAL ? 8 : SEED_MIN_BUYERS;

    const candidates: Candidate[] = [];
    for (const watch of this.watches.values()) {
      const mint = watch.mint;
      if (busy.has(mint) || state.positions.has(mint)) continue;
      if (this.legs.has(mint)) continue;
      if ((this.cooldownUntil.get(mint) ?? 0) > slot) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      if (slot - watch.lastTradeSlot > SEED_TAPE_ALIVE_SLOTS) continue;
      if (watch.trades < SEED_MIN_TRADES) continue;
      if (watch.buyers.size < minBuyers) continue;

      const reserve = reserveSol(state, mint);
      if (reserve < minReserve || reserve > SEED_MAX_RESERVE_SOL) continue;
      if (sellShare(watch.buySol, watch.sellSol) > SEED_MAX_SELL_SHARE) {
        continue;
      }
      if (creatorDumpShare(watch) > SEED_MAX_CREATOR_DUMP) continue;

      let recentBuy = 0;
      let recentSell = 0;
      let recentPrints = 0;
      for (const print of watch.recent) {
        if (slot - print.slot > SEED_TAPE_ALIVE_SLOTS) continue;
        recentPrints += 1;
        if (print.isBuy) recentBuy += print.sol;
        else recentSell += print.sol;
      }
      if (recentPrints < 2) continue;
      if (
        sellShare(recentBuy, recentSell) > SEED_MAX_RECENT_SELL_SHARE
      ) {
        continue;
      }

      const price = spotPrice(state, mint);
      if (price <= 0 || watch.peakPrice <= 0) continue;
      if (price < watch.peakPrice * SEED_MIN_PRICE_VS_PEAK) continue;

      const score = this.seedScore(watch, reserve, slot);
      if (score < minScore) continue;
      candidates.push({ mint, score, reserveSol: reserve });
    }

    candidates.sort((a, b) =>
      b.score - a.score || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0),
    );
    return candidates;
  }

  private seedOrder(
    state: BotState,
    cand: Candidate,
    equity: number,
    sizeScale: number,
    budget: number,
  ): { input: OrderInput; sol: number } | null {
    const lane = (DEPLOY_SHARE * equity) / LANES;
    let size = Math.max(SEED_FLOOR_SOL, SEED_LANE_SHARE * lane) * sizeScale;
    size = Math.min(size, SEED_MAX_RESERVE_SHARE * cand.reserveSol);
    return this.buyOrder(state, cand.mint, size, equity, budget, true);
  }

  // ------------------------------------------------------------ pyramids

  private pyramidCandidates(
    state: BotState,
    slot: number,
    busy: Set<string>,
  ): Candidate[] {
    const candidates: Candidate[] = [];
    for (const [mint, leg] of this.legs) {
      if (busy.has(mint) || leg.seedPending) continue;
      if (!state.positions.has(mint)) continue;
      if (leg.rungsThisLeg >= MAX_RUNGS_PER_LEG) continue;
      if (leg.totalAdds >= MAX_ADDS_PER_MINT) continue;
      if (slot - leg.lastAddSlot < RUNG_MIN_GAP_SLOTS) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;

      const multiple = spotMultiple(state, mint);
      if (multiple < RUNG_MIN_MULTIPLE) continue; // strength only
      const reserve = reserveSol(state, mint);
      if (reserve > RUNG_MAX_RESERVE_SOL) continue;
      const price = spotPrice(state, mint);
      const reserveRise =
        leg.lastAddReserveSol > 0
          ? reserve / leg.lastAddReserveSol - 1
          : 0;
      const priceRise =
        leg.lastAddPrice > 0 && price > 0 ? price / leg.lastAddPrice - 1 : 0;
      if (reserveRise < RUNG_RESERVE_RISE && priceRise < RUNG_PRICE_RISE) {
        continue;
      }

      const watch = this.watches.get(mint);
      if (watch) {
        if (creatorDumpShare(watch) >= SEED_MAX_CREATOR_DUMP) continue;
        if (watch.peakPrice > 0 && price < watch.peakPrice * 0.85) continue;
        let recentBuy = 0;
        let recentSell = 0;
        for (const print of watch.recent) {
          if (slot - print.slot > SEED_TAPE_ALIVE_SLOTS) continue;
          if (print.isBuy) recentBuy += print.sol;
          else recentSell += print.sol;
        }
        if (sellShare(recentBuy, recentSell) > 0.45) continue;
      }

      // Stronger, faster climbs rank first when buy slots are scarce.
      const score =
        clamp01(reserveRise / 0.4) * 0.6 + clamp01((multiple - 1) / 2) * 0.4;
      candidates.push({ mint, score, reserveSol: reserve });
    }
    candidates.sort((a, b) =>
      b.score - a.score || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0),
    );
    return candidates;
  }

  private pyramidOrder(
    state: BotState,
    cand: Candidate,
    equity: number,
    sizeScale: number,
    budget: number,
  ): { input: OrderInput; sol: number } | null {
    const leg = this.legs.get(cand.mint);
    if (!leg) return null;
    const lane = (DEPLOY_SHARE * equity) / LANES;
    // Rungs start bold and taper: early strength is where the multiple
    // is made, late rungs mostly defend the average entry.
    const rungShare = Math.max(0.4, 0.9 - 0.07 * leg.rungsThisLeg);
    let size = rungShare * lane * sizeScale;
    size = Math.min(size, 0.15 * cand.reserveSol);
    const order = this.buyOrder(state, cand.mint, size, equity, budget, false);
    if (!order) return null;
    leg.rungsThisLeg += 1;
    leg.totalAdds += 1;
    leg.lastAddSlot = state.slot;
    leg.lastAddReserveSol = cand.reserveSol;
    leg.lastAddPrice = spotPrice(state, cand.mint);
    return order;
  }

  // ------------------------------------------------------------ buy sizing

  /**
   * Clamp a desired buy by every hard limit at once: the harness order
   * cap for this mint, the per-mint equity cap, the batch budget, and
   * free cash above the buffer. Refuse sizes so small that fees and
   * slippage would need a miracle to overcome.
   */
  private buyOrder(
    state: BotState,
    mint: string,
    desiredSol: number,
    equity: number,
    budget: number,
    isSeed: boolean,
  ): { input: OrderInput; sol: number } | null {
    if (budget <= 0 || desiredSol <= 0) return null;

    const holding = state.positions.get(mint);
    const heldValue = holding
      ? realisableSol(state, mint, holding.token_amount)
      : 0;
    const mintRoom =
      PER_MINT_CAP * equity - heldValue - this.pendingBuySol(state, mint);
    const harnessCap = Number(state.maxBuyLamports(mint)) / SOL;
    if (harnessCap <= 0) return null;

    const txFee = Number(state.txFeeLamports()) / SOL;
    const cashRoom =
      Number(state.freeCashLamports()) / SOL - CASH_BUFFER_SOL - txFee;

    const size = Math.min(
      desiredSol,
      budget,
      mintRoom,
      harnessCap * 0.98,
      cashRoom,
    );
    const minFill = isSeed ? SEED_MIN_FILL_SOL : 0.06;
    if (size < minFill) return null;

    const lamports = BigInt(Math.floor(size * SOL));
    if (lamports <= 0n) return null;
    return {
      input: {
        side: 'buy',
        mint,
        quote_lamports: lamports,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      },
      sol: Number(lamports) / SOL,
    };
  }
}

export function createStrategy(): Bot {
  return new FeeAwareMomentum();
}
