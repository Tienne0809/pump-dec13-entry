// Dispersed-ladder paper-replay strategy.
//
// Fidelity note: this keeps the one measured-positive shape intact — many
// small lanes, a strict fresh-tape entry gate, progressive profit-only adds,
// staged banks, and a drawdown governor — and scales seed size only
// modestly. The anti-starvation rule is structural: there is no seed pacing,
// no score bar that rises with breadth, and no per-batch seed cap below the
// harness order cap. Whenever the gate passes and a lane plus cash are free,
// a seed is sent. Score only ranks candidates when there are more of them
// than free lanes (or cash for only some of them).
//
// Everything is deterministic: decisions depend only on harness state and
// batch contents. No clock, no randomness, no network, no environment.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;
const SLIPPAGE_BPS = 1500;

// Lane book: at most 28 concurrent mints, 94% of equity deployable, one mint
// never carries more than 24% of equity in cost. The lane budget divides
// deployable equity by 22 effective lanes (not the 28 hard cap), so a 70%
// seed at 10 SOL equity is about 0.30 SOL — a modest scale-up of the
// measured ~0.253 SOL typical seed, with the 28-lane cap still dispersing
// risk and cash recycling through banks funding later lanes.
const MAX_LANES = 28;
const EFFECTIVE_LANES = 22;
const DEPLOY_FRACTION = 0.94;
const PER_MINT_CAP_FRACTION = 0.24;
const BREADTH_TARGET = 40; // distinct mints seeded; never tightens the gate
const CASH_BUFFER = 20_000_000n; // 0.02 SOL kept back from buys

// Entry gate (fresh, broad, still near its peak, creator not dumping).
const GATE_MIN_RESERVE = 3n * SOL;
const GATE_MIN_BUYERS = 6;
const GATE_MIN_TRADES = 8;
const GATE_MAX_SELL_SHARE = 0.38;
const GATE_MIN_NEAR_PEAK = 0.86;
const GATE_MAX_CREATOR_DUMP_SHARE = 0.15;
const GATE_MAX_TAPE_SLOTS = 400;

// Seed sizing: 70% of a lane, 0.2 SOL floor, at most 18% of real reserve.
const SEED_LANE_FRACTION = 0.7;
const SEED_FLOOR = 200_000_000n;
const SEED_RESERVE_CAP = 0.18;
const SEED_MIN_VIABLE = 80_000_000n; // below this a capped seed is dust

// Pyramid: up to 8 profit-only rungs, at least 20 slots apart, triggered by
// price +7% or reserve +11% since the last add, sized 55%..110% of a lane.
const MAX_RUNGS = 8;
const RUNG_MIN_GAP_SLOTS = 20;
const RUNG_PRICE_TRIGGER = 1.07;
const RUNG_RESERVE_TRIGGER = 1.11;
const RUNG_MIN_LANE_FRACTION = 0.55;
const RUNG_MAX_LANE_FRACTION = 1.1;
const RUNG_MIN_VIABLE = 50_000_000n;

// Banks and the graduation boundary.
const BANKS: ReadonlyArray<{ multiple: number; fraction: number }> = [
  { multiple: 1.6, fraction: 0.35 },
  { multiple: 2.5, fraction: 0.4 },
  { multiple: 4, fraction: 0.5 },
  { multiple: 7, fraction: 0.55 },
];
const BOUNDARY_PARTIAL_RESERVE = 68n * SOL;
const BOUNDARY_PARTIAL_FRACTION = 0.7;
const BOUNDARY_FULL_RESERVE = 76n * SOL;

// Exits.
const STOP_MULTIPLE = 0.72; // -28%
const RESERVE_DD_EXIT = 0.18; // reserve 18% under its peak ...
const RESERVE_DD_MAX_MULTIPLE = 1.1; // ... while still below 1.1x
const CREATOR_DUMP_EXIT_SHARE = 0.22;
const STALL_MIN_AGE_SLOTS = 650;
const STALL_NO_PEAK_SLOTS = 500;
const STALL_MAX_MULTIPLE = 1.6;
const TRAIL_PARTIAL_PEAK = 1.8;
const TRAIL_PARTIAL_GIVEBACK = 0.4;
const TRAIL_PARTIAL_FRACTION = 0.65;
const TRAIL_FULL_PEAK = 3.5;
const TRAIL_FULL_GIVEBACK = 0.5;
const COOLDOWN_SLOTS = 90;

// Drawdown governor on peak equity: full size to 28% DD, 60% to 38%, 25%
// to 43%, no new risk beyond 43%, flatten everything at 46%.
const GOV_FULL_DD = 0.28;
const GOV_MID_DD = 0.38;
const GOV_LOW_DD = 0.43;
const GOV_FLATTEN_DD = 0.46;

// Replay window: a 6h replay at ~400ms slots is ~54,000 slots. Seed until
// 91% of it, add until 94%, flatten from 97% (the harness flattens at the
// end regardless; this just stops late entries stranding in the close).
const WINDOW_SLOTS = 54_000;
const SEED_UNTIL = 0.91;
const ADD_UNTIL = 0.94;
const FLATTEN_FROM = 0.97;

interface Tape {
  mint: string;
  creator: string | null;
  firstSeenSlot: number;
  createdSlot: number | null;
  trades: number;
  buyers: Set<string>;
  buyVolume: bigint;
  sellVolume: bigint;
  creatorSellVolume: bigint;
  peakPrice: number;
  complete: boolean;
}

interface Held {
  mint: string;
  firstHeldSlot: number;
  peakMultiple: number;
  peakReserve: bigint;
  lastPeakSlot: number;
  rungsUsed: number;
  lastAddSlot: number;
  lastAddPrice: number;
  lastAddReserve: bigint;
  banksDone: Set<number>;
  boundaryDone: boolean;
  trailPartialDone: boolean;
  creatorSellAtEntry: bigint;
  entryReserve: bigint;
}

interface SentMeta {
  mint: string;
  kind: 'seed' | 'add' | 'bank' | 'boundary' | 'trail' | 'exit';
  bankMultiple: number | null;
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n || virtualQuote <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function minBig(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

function fractionOf(amount: bigint, fraction: number): bigint {
  if (amount <= 0n || fraction <= 0) return 0n;
  // Fractions above 1 are used for trigger levels (e.g. reserve +11%).
  return (amount * BigInt(Math.round(fraction * 10_000))) / 10_000n;
}

export class Chase6 {
  private tapes = new Map<string, Tape>();
  private held = new Map<string, Held>();
  private sent = new Map<string, SentMeta>();
  private cooldownUntil = new Map<string, number>();
  private seededMints = new Set<string>();
  private firstSlot: number | null = null;
  private peakEquity = 0n;
  private nextId = 1;
  private lastPruneSlot = -1;

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (this.firstSlot === null) this.firstSlot = slot;
    this.ingestFills(batch);
    this.ingestEvents(batch);
    this.syncHeld(state, slot);
    this.prune(slot, state);

    const equity = this.equityOf(state);
    if (equity > this.peakEquity) this.peakEquity = equity;
    const drawdown =
      this.peakEquity > 0n
        ? Number(this.peakEquity - equity) / Number(this.peakEquity)
        : 0;
    const progress = (slot - this.firstSlot) / WINDOW_SLOTS;
    const flattenAll = progress >= FLATTEN_FROM || drawdown >= GOV_FLATTEN_DD;
    const governor =
      drawdown <= GOV_FULL_DD
        ? 1
        : drawdown <= GOV_MID_DD
          ? 0.6
          : drawdown <= GOV_LOW_DD
            ? 0.25
            : 0;

    const orderCap = Math.max(0, state.hello.caps.max_orders_per_batch);
    const orders: OrderInput[] = [];
    // Cash still free after pending orders and after orders queued here.
    let freeCash = state.freeCashLamports();
    const txFee = state.txFeeLamports();
    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    const queueSell = (
      mint: string,
      tokens: bigint,
      kind: SentMeta['kind'],
      bankMultiple: number | null,
    ): boolean => {
      if (tokens <= 0n || orders.length >= orderCap) return false;
      const id = `c6-${this.nextId++}`;
      orders.push({
        side: 'sell',
        client_id: id,
        mint,
        token_amount: tokens,
        max_slippage_bps: SLIPPAGE_BPS,
      });
      this.sent.set(id, { mint, kind, bankMultiple });
      pendingMints.add(mint);
      freeCash -= txFee;
      return true;
    };
    const queueBuy = (
      mint: string,
      amount: bigint,
      kind: SentMeta['kind'],
    ): boolean => {
      if (amount <= 0n || orders.length >= orderCap) return false;
      const id = `c6-${this.nextId++}`;
      orders.push({
        side: 'buy',
        client_id: id,
        mint,
        quote_lamports: amount,
        max_slippage_bps: SLIPPAGE_BPS,
      });
      this.sent.set(id, { mint, kind, bankMultiple: null });
      pendingMints.add(mint);
      freeCash -= amount + txFee;
      return true;
    };

    // Cost already committed: held cost plus pending buys.
    let committedCost = 0n;
    for (const h of state.positions.values()) committedCost += h.cost_lamports;
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') committedCost += BigInt(p.order.quote_lamports);
    }
    const deployCap = fractionOf(equity, DEPLOY_FRACTION);
    const perMintCap = fractionOf(equity, PER_MINT_CAP_FRACTION);
    const laneBudget =
      equity > 0n
        ? fractionOf(equity, DEPLOY_FRACTION) / BigInt(EFFECTIVE_LANES)
        : 0n;

    // ---- 1. exits and banks, one sell per mint, worst news first ----
    for (const mint of [...state.positions.keys()].sort()) {
      if (orders.length >= orderCap) break;
      if (pendingMints.has(mint)) continue;
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      const held = this.held.get(mint);
      if (!pos || !curve || !held || pos.token_amount <= 0n) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const multiple = this.multipleOf(state, mint);
      if (multiple > held.peakMultiple) held.peakMultiple = multiple;
      if (curve.real_quote_reserves > held.peakReserve) {
        held.peakReserve = curve.real_quote_reserves;
        held.lastPeakSlot = slot;
      }
      if (price > 0 && this.tapes.get(mint) && price >= (this.tapes.get(mint)?.peakPrice ?? 0)) {
        held.lastPeakSlot = slot;
      }
      const tape = this.tapes.get(mint);
      const tokens = pos.token_amount;
      const reserve = curve.real_quote_reserves;

      let sellFraction = 0;
      let kind: SentMeta['kind'] = 'exit';
      let bankMultiple: number | null = null;

      if (flattenAll || curve.complete) {
        sellFraction = 1;
      } else if (reserve >= BOUNDARY_FULL_RESERVE) {
        sellFraction = 1;
        kind = 'boundary';
      } else if (multiple > 0 && multiple <= STOP_MULTIPLE) {
        sellFraction = 1;
      } else if (this.creatorDumped(tape, held)) {
        sellFraction = 1;
      } else if (
        held.peakReserve > 0n &&
        reserve <= fractionOf(held.peakReserve, 1 - RESERVE_DD_EXIT) &&
        multiple > 0 &&
        multiple < RESERVE_DD_MAX_MULTIPLE
      ) {
        sellFraction = 1;
      } else if (
        held.peakMultiple >= TRAIL_FULL_PEAK &&
        multiple > 0 &&
        multiple <= held.peakMultiple * (1 - TRAIL_FULL_GIVEBACK)
      ) {
        sellFraction = 1;
        kind = 'trail';
      } else if (
        !held.trailPartialDone &&
        held.peakMultiple >= TRAIL_PARTIAL_PEAK &&
        multiple > 0 &&
        multiple <= held.peakMultiple * (1 - TRAIL_PARTIAL_GIVEBACK)
      ) {
        sellFraction = TRAIL_PARTIAL_FRACTION;
        kind = 'trail';
      } else if (!held.boundaryDone && reserve >= BOUNDARY_PARTIAL_RESERVE) {
        sellFraction = BOUNDARY_PARTIAL_FRACTION;
        kind = 'boundary';
      } else if (
        slot - held.firstHeldSlot >= STALL_MIN_AGE_SLOTS &&
        slot - held.lastPeakSlot >= STALL_NO_PEAK_SLOTS &&
        multiple > 0 &&
        multiple < STALL_MAX_MULTIPLE
      ) {
        sellFraction = 1;
      } else {
        // Highest unbanked bank crossed wins; lower banks are then done too,
        // so a jump through several levels banks once, not in a cascade.
        let crossed: { multiple: number; fraction: number } | null = null;
        for (const bank of BANKS) {
          if (multiple >= bank.multiple && !held.banksDone.has(bank.multiple)) {
            crossed = bank;
          }
        }
        if (crossed) {
          sellFraction = crossed.fraction;
          kind = 'bank';
          bankMultiple = crossed.multiple;
        }
      }

      if (sellFraction > 0) {
        const amount =
          sellFraction >= 1 ? tokens : fractionOf(tokens, sellFraction);
        if (queueSell(mint, amount, kind, bankMultiple)) {
          if (kind === 'bank' && bankMultiple !== null) {
            for (const bank of BANKS) {
              if (bank.multiple <= bankMultiple) held.banksDone.add(bank.multiple);
            }
          }
          if (kind === 'boundary') held.boundaryDone = true;
          if (kind === 'trail' && sellFraction < 1) held.trailPartialDone = true;
        }
      }
    }

    // ---- 2. seeds: gate passes + lane free + cash free => seed ----
    // No pacing, no rising bar, no batch cap below the harness cap. Breadth
    // past the 40-mint target changes nothing about the gate.
    if (!flattenAll && governor > 0 && progress < SEED_UNTIL) {
      const laneCap = Math.min(MAX_LANES, state.hello.caps.max_open_positions);
      let freeLanes = laneCap - state.committedPositionCount();
      if (freeLanes > 0 && orders.length < orderCap) {
        const candidates: Array<{ mint: string; score: number; reserve: bigint }> = [];
        for (const tape of this.tapes.values()) {
          const mint = tape.mint;
          if (tape.complete || state.positions.has(mint) || pendingMints.has(mint)) continue;
          if ((this.cooldownUntil.get(mint) ?? -1) > slot) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          const reserve = curve.real_quote_reserves;
          if (reserve < GATE_MIN_RESERVE) continue;
          if (tape.buyers.size < GATE_MIN_BUYERS) continue;
          if (tape.trades < GATE_MIN_TRADES) continue;
          const tapeStart = tape.createdSlot ?? tape.firstSeenSlot;
          if (slot - tapeStart > GATE_MAX_TAPE_SLOTS) continue;
          const gross = tape.buyVolume + tape.sellVolume;
          if (gross <= 0n) continue;
          const sellShare = Number(tape.sellVolume) / Number(gross);
          if (sellShare > GATE_MAX_SELL_SHARE) continue;
          if (tape.buyVolume <= 0n) continue;
          const creatorShare =
            Number(tape.creatorSellVolume) / Number(tape.buyVolume);
          if (creatorShare > GATE_MAX_CREATOR_DUMP_SHARE) continue;
          const price = priceOf(
            curve.virtual_quote_reserves,
            curve.virtual_token_reserves,
          );
          if (price <= 0 || tape.peakPrice <= 0) continue;
          const nearPeak = price / tape.peakPrice;
          if (nearPeak < GATE_MIN_NEAR_PEAK) continue;
          // Ranking only: breadth of buyers, tape depth, reserve size and
          // closeness to peak, penalised by sell share. No threshold here.
          const score =
            tape.buyers.size * 2 +
            Math.min(tape.trades, 60) * 0.25 +
            Number(reserve) / Number(SOL) +
            nearPeak * 10 -
            sellShare * 10;
          candidates.push({ mint, score, reserve });
        }
        candidates.sort((a, b) =>
          b.score !== a.score
            ? b.score - a.score
            : a.mint < b.mint
              ? -1
              : a.mint > b.mint
                ? 1
                : 0,
        );

        // Breadth is recorded, never enforced: reaching the target does
        // not raise the bar or stop seeding.
        const breadthReached = this.seededMints.size >= BREADTH_TARGET;
        void breadthReached;
        const laneSeed = fractionOf(laneBudget, SEED_LANE_FRACTION);
        const intendedSeed = fractionOf(
          laneSeed > SEED_FLOOR ? laneSeed : SEED_FLOOR,
          governor,
        );
        for (const cand of candidates) {
          if (freeLanes <= 0 || orders.length >= orderCap) break;
          let amount = intendedSeed;
          amount = minBig(amount, fractionOf(cand.reserve, SEED_RESERVE_CAP));
          amount = minBig(amount, state.maxBuyLamports(cand.mint));
          amount = minBig(amount, perMintCap);
          amount = minBig(amount, deployCap - committedCost);
          amount = minBig(amount, freeCash - CASH_BUFFER - txFee);
          const viable =
            intendedSeed < SEED_MIN_VIABLE
              ? intendedSeed / 2n
              : SEED_MIN_VIABLE;
          if (amount < viable || amount <= 0n) continue;
          if (queueBuy(cand.mint, amount, 'seed')) {
            freeLanes -= 1;
            committedCost += amount;
            this.seededMints.add(cand.mint);
          }
        }
      }
    }

    // ---- 3. pyramid adds: profit-only, never into a dip ----
    if (!flattenAll && governor > 0 && progress < ADD_UNTIL) {
      const addable: Array<{ mint: string; multiple: number }> = [];
      for (const mint of state.positions.keys()) {
        if (pendingMints.has(mint)) continue;
        addable.push({ mint, multiple: this.multipleOf(state, mint) });
      }
      addable.sort((a, b) =>
        b.multiple !== a.multiple
          ? b.multiple - a.multiple
          : a.mint < b.mint
            ? -1
            : a.mint > b.mint
              ? 1
              : 0,
      );
      for (const { mint, multiple } of addable) {
        if (orders.length >= orderCap) break;
        const held = this.held.get(mint);
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        const tape = this.tapes.get(mint);
        if (!held || !pos || !curve || curve.complete) continue;
        if (held.rungsUsed >= MAX_RUNGS) continue;
        if (slot - held.lastAddSlot < RUNG_MIN_GAP_SLOTS) continue;
        if (multiple <= 1) continue; // profit-only
        const price = priceOf(
          curve.virtual_quote_reserves,
          curve.virtual_token_reserves,
        );
        if (price <= 0 || held.lastAddPrice <= 0) continue;
        if (price < held.lastAddPrice) continue; // no dip-adds
        if (tape && tape.peakPrice > 0 && price / tape.peakPrice < GATE_MIN_NEAR_PEAK) {
          continue;
        }
        if (this.creatorDumped(tape, held)) continue;
        const priceTrigger = price >= held.lastAddPrice * RUNG_PRICE_TRIGGER;
        const reserveTrigger =
          held.lastAddReserve > 0n &&
          curve.real_quote_reserves >=
            fractionOf(held.lastAddReserve, RUNG_RESERVE_TRIGGER);
        if (!priceTrigger && !reserveTrigger) continue;

        const rungFraction =
          RUNG_MIN_LANE_FRACTION +
          ((RUNG_MAX_LANE_FRACTION - RUNG_MIN_LANE_FRACTION) * held.rungsUsed) /
            (MAX_RUNGS - 1);
        const intended = fractionOf(fractionOf(laneBudget, rungFraction), governor);
        let amount = intended;
        amount = minBig(amount, fractionOf(curve.real_quote_reserves, SEED_RESERVE_CAP));
        amount = minBig(amount, state.maxBuyLamports(mint));
        amount = minBig(amount, perMintCap - pos.cost_lamports);
        amount = minBig(amount, deployCap - committedCost);
        amount = minBig(amount, freeCash - CASH_BUFFER - txFee);
        const viable =
          intended < RUNG_MIN_VIABLE ? intended / 2n : RUNG_MIN_VIABLE;
        if (amount < viable || amount <= 0n) continue;
        if (queueBuy(mint, amount, 'add')) {
          held.rungsUsed += 1;
          held.lastAddSlot = slot;
          held.lastAddPrice = price;
          held.lastAddReserve = curve.real_quote_reserves;
          committedCost += amount;
        }
      }
    }

    return orders;
  }

  private equityOf(state: BotState): bigint {
    let equity = state.cash;
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (!curve || curve.virtual_token_reserves <= 0n) {
        equity += pos.cost_lamports;
        continue;
      }
      // Spot mark: tokens * virtual quote / virtual token reserves.
      equity +=
        (pos.token_amount * curve.virtual_quote_reserves) /
        curve.virtual_token_reserves;
    }
    return equity;
  }

  private multipleOf(state: BotState, mint: string): number {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (!pos || !curve || pos.cost_lamports <= 0n) return 0;
    if (curve.virtual_token_reserves <= 0n) return 0;
    const value =
      (pos.token_amount * curve.virtual_quote_reserves) /
      curve.virtual_token_reserves;
    return Number(value) / Number(pos.cost_lamports);
  }

  private creatorDumped(tape: Tape | undefined, held: Held): boolean {
    if (!tape) return false;
    if (
      tape.buyVolume > 0n &&
      Number(tape.creatorSellVolume) / Number(tape.buyVolume) >
        CREATOR_DUMP_EXIT_SHARE
    ) {
      return true;
    }
    if (held.entryReserve > 0n) {
      const sinceEntry = tape.creatorSellVolume - held.creatorSellAtEntry;
      if (
        sinceEntry > 0n &&
        sinceEntry > fractionOf(held.entryReserve, CREATOR_DUMP_EXIT_SHARE)
      ) {
        return true;
      }
    }
    return false;
  }

  private ingestFills(batch: Batch): void {
    for (const fill of batch.fills) {
      const meta = this.sent.get(fill.client_id);
      if (!meta) continue;
      this.sent.delete(fill.client_id);
      if (fill.status === 'filled') continue;
      // A refused order must not consume its one-shot level: unmark it so
      // the next batch can retry, with a short pause only for buys.
      const held = this.held.get(meta.mint);
      if (meta.kind === 'seed') {
        if (!held) this.seededMints.delete(meta.mint);
        this.cooldownUntil.set(meta.mint, batch.slot + RUNG_MIN_GAP_SLOTS);
      } else if (meta.kind === 'add' && held) {
        held.rungsUsed = Math.max(0, held.rungsUsed - 1);
        held.lastAddSlot = batch.slot - RUNG_MIN_GAP_SLOTS + 10;
      } else if (meta.kind === 'bank' && held && meta.bankMultiple !== null) {
        for (const bank of BANKS) {
          if (bank.multiple <= meta.bankMultiple) held.banksDone.delete(bank.multiple);
        }
      } else if (meta.kind === 'boundary' && held) {
        held.boundaryDone = false;
      } else if (meta.kind === 'trail' && held) {
        held.trailPartialDone = false;
      }
    }
  }

  private tapeFor(mint: string, slot: number): Tape {
    let tape = this.tapes.get(mint);
    if (!tape) {
      tape = {
        mint,
        creator: null,
        firstSeenSlot: slot,
        createdSlot: null,
        trades: 0,
        buyers: new Set<string>(),
        buyVolume: 0n,
        sellVolume: 0n,
        creatorSellVolume: 0n,
        peakPrice: 0,
        complete: false,
      };
      this.tapes.set(mint, tape);
    }
    return tape;
  }

  private ingestEvents(batch: Batch): void {
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        const tape = this.tapeFor(event.mint, event.slot);
        tape.creator = event.creator;
        tape.createdSlot = event.slot;
        const price = priceOf(
          BigInt(event.virtual_quote_reserves),
          BigInt(event.virtual_token_reserves),
        );
        if (price > tape.peakPrice) tape.peakPrice = price;
      } else if (event.event === 'TradeEvent') {
        const tape = this.tapeFor(event.mint, event.slot);
        if (!tape.creator) tape.creator = event.creator;
        tape.trades += 1;
        const quote = BigInt(event.quote_amount);
        const volume = quote > 0n ? quote : BigInt(event.sol_amount);
        if (event.is_buy) {
          tape.buyers.add(event.user);
          tape.buyVolume += volume;
        } else {
          tape.sellVolume += volume;
          if (tape.creator !== null && event.user === tape.creator) {
            tape.creatorSellVolume += volume;
          }
        }
        const price = priceOf(
          BigInt(event.virtual_quote_reserves),
          BigInt(event.virtual_token_reserves),
        );
        if (price > tape.peakPrice) tape.peakPrice = price;
      } else {
        const tape = this.tapeFor(event.mint, event.slot);
        tape.complete = true;
      }
    }
  }

  private syncHeld(state: BotState, slot: number): void {
    for (const mint of state.positions.keys()) {
      if (this.held.has(mint)) continue;
      const curve = state.curves.get(mint);
      const tape = this.tapes.get(mint);
      const multiple = this.multipleOf(state, mint);
      this.held.set(mint, {
        mint,
        firstHeldSlot: slot,
        peakMultiple: Math.max(multiple, 1),
        peakReserve: curve ? curve.real_quote_reserves : 0n,
        lastPeakSlot: slot,
        rungsUsed: 0,
        lastAddSlot: slot,
        lastAddPrice: curve
          ? priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves)
          : 0,
        lastAddReserve: curve ? curve.real_quote_reserves : 0n,
        banksDone: new Set<number>(),
        boundaryDone: false,
        trailPartialDone: false,
        creatorSellAtEntry: tape ? tape.creatorSellVolume : 0n,
        entryReserve: curve ? curve.real_quote_reserves : 0n,
      });
      this.seededMints.add(mint);
    }
    const pendingBuys = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') pendingBuys.add(p.order.mint);
    }
    for (const mint of [...this.held.keys()]) {
      if (!state.positions.has(mint) && !pendingBuys.has(mint)) {
        this.held.delete(mint);
        // 90-slot cooldown, then re-entry is allowed through the same gate.
        this.cooldownUntil.set(mint, slot + COOLDOWN_SLOTS);
      }
    }
  }

  private prune(slot: number, state: BotState): void {
    if (slot - this.lastPruneSlot < 250) return;
    this.lastPruneSlot = slot;
    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);
    for (const [mint, tape] of [...this.tapes]) {
      if (state.positions.has(mint) || pendingMints.has(mint)) continue;
      if (slot - tape.firstSeenSlot > 2000) this.tapes.delete(mint);
    }
    for (const [mint, until] of [...this.cooldownUntil]) {
      if (until <= slot && !state.positions.has(mint)) {
        this.cooldownUntil.delete(mint);
      }
    }
  }
}
