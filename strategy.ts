// Chase-style momentum bot for the pump.fun 6h free paper replay.
//
// Idea in one line: get in early and big on curves whose tape is still
// buy-led, pyramid hard into anything that keeps rising, bank slices on the
// way up, cut losers fast, and let a drawdown governor shrink size before a
// bad stretch can end the run. Capital is meant to be working, not parked:
// roughly 98% of equity is deployable across at most 16 concurrent lanes.
//
// Everything here is deterministic: no clock, no environment, no randomness.
// Time inside the replay is read from event timestamps and slot numbers.

import type {
  Batch,
  BotState,
  ChainEvent,
  OrderInput,
} from './vendor/makefun-bot.ts';
import { LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// ---- portfolio shape -------------------------------------------------------
const DEPLOY_FRACTION = 0.98; // share of equity allowed to be at work
const MAX_LANES = 16; // concurrent positions we are willing to run
const PER_MINT_CAP = 0.38; // one mint may not exceed this share of equity
const CASH_BUFFER_LAMPORTS = 10_000_000n; // keep ~0.01 SOL untouched
const BREADTH_GOAL = 40; // distinct mints we aim to touch over the window

// ---- seeding ---------------------------------------------------------------
const SEED_MIN_RESERVE_SOL = 0.8;
const SEED_MIN_BUYERS = 3;
const SEED_MIN_TRADES = 4;
const SEED_MAX_SELL_SHARE = 0.46; // lifetime tape
const SEED_MAX_RECENT_SELL_SHARE = 0.48; // last slice of tape
const SEED_MIN_PEAK_FRACTION = 0.78; // price must hold 78% of its peak
const SEED_MAX_CREATOR_DUMP = 0.25;
const SEED_MAX_TAPE_AGE_SLOTS = 250;
const SEED_LANE_FRACTION = 0.85;
const SEED_FLOOR_SOL = 0.25;
const SEED_RESERVE_CAP = 0.22; // never take more than 22% of the reserve

// ---- pyramiding ------------------------------------------------------------
const MAX_RUNGS = 14;
const RUNG_MIN_GAP_SLOTS = 8;
const RUNG_PRICE_TRIGGER = 1.015; // +1.5% since the last rung
const RUNG_RESERVE_TRIGGER = 1.04; // or +4% reserve since the last rung
const RUNG_MIN_LANE = 0.45;
const RUNG_MAX_LANE = 1.3;
const DIP_ADD_LANE = 0.3;
const DIP_MIN_RESERVE_FRACTION = 0.84; // reserve still near its peak
const BUY_SLIPPAGE_BPS = 2000; // wide tolerance: fill rate beats precision
const SELL_SLIPPAGE_BPS = 2500;
const URGENT_SELL_SLIPPAGE_BPS = 6000;

// ---- banking and exits -----------------------------------------------------
const BANK_LADDER: ReadonlyArray<readonly [number, number]> = [
  [2, 0.25],
  [3.5, 0.3],
  [6, 0.35],
  [10, 0.4],
];
const BOUNDARY_SOFT_SOL = 72; // near curve completion: bank half
const BOUNDARY_HARD_SOL = 80; // essentially complete: leave entirely
const STOP_MULTIPLE = 0.62; // -38% from cost
const RESERVE_DRAWDOWN_EXIT = 0.26; // reserve 26% off peak while not winning
const SHOCK_RESERVE_FRACTION = 0.82; // sudden reserve air-pocket
const SHOCK_SELL_FRACTION = 0.6;
const CREATOR_DUMP_EXIT = 0.3;
const STALL_SLOTS = 400;
const STALL_SLOTS_LOSING = 250;
const DEAD_MONEY_SLOTS = 900;
const TRAIL_BANK_GIVEBACK = 0.45; // from peak multiple, at 2x or better
const TRAIL_BANK_FRACTION = 0.7;
const TRAIL_EXIT_GIVEBACK = 0.5; // from a 4x-or-better peak: full exit
const COOLDOWN_SLOTS = 60;

// ---- drawdown governor -----------------------------------------------------
// [drawdown ceiling, size factor] pairs, checked in order.
const GOVERNOR: ReadonlyArray<readonly [number, number]> = [
  [0.32, 1],
  [0.4, 0.6],
  [0.45, 0.25],
];
const GOVERNOR_FLATTEN_DRAWDOWN = 0.475;

// ---- replay window ---------------------------------------------------------
const WINDOW_SECONDS = 6 * 60 * 60; // six-hour replay
const WINDOW_SLOTS = 54_000; // nominal slot count for six hours
const SEED_UNTIL = 0.94;
const ADD_UNTIL = 0.96;
const FLATTEN_AT = 0.98;

interface TapePrint {
  buy: boolean;
  sol: number;
  slot: number;
}

interface ReserveSnap {
  slot: number;
  reserveSol: number;
}

// Everything remembered about one mint's market, held or not.
interface MintMemory {
  creator: string | null;
  buyers: Set<string>;
  buySol: number;
  sellSol: number;
  creatorBuySol: number;
  creatorSellSol: number;
  recent: TapePrint[];
  snaps: ReserveSnap[];
  peakPrice: number;
  peakReserveSol: number;
  lastTradeSlot: number;
  firstSeenSlot: number;
}

// One open (or just-seeded) episode in a mint.
interface Episode {
  entrySlot: number;
  lastRungSlot: number;
  lastRungPrice: number;
  lastRungReserveSol: number;
  rungs: number;
  peakMultiple: number;
  lastProgressSlot: number;
  banksTaken: Set<number>;
  boundaryBanked: boolean;
  trailBanked: boolean;
  shockBanked: boolean;
}

function clamp(value: number, low: number, high: number): number {
  return value < low ? low : value > high ? high : value;
}

function solToLamports(sol: number): bigint {
  if (!Number.isFinite(sol) || sol <= 0) return 0n;
  return BigInt(Math.floor(sol * SOL));
}

function lamportsToSol(lamports: bigint): number {
  return Number(lamports) / SOL;
}

// Spot price in SOL per token from virtual reserves; 0 when unknown.
function spotPrice(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0;
  return lamportsToSol(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function reserveSol(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  return curve ? lamportsToSol(curve.real_quote_reserves) : 0;
}

// Realisable value of a holding: what the curve would pay for all of it at
// once under constant product, ignoring fees. Deliberately below mark value.
function holdingValueSol(state: BotState, mint: string): number {
  const holding = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!holding || !curve || holding.token_amount === 0n) return 0;
  const tokens = Number(holding.token_amount);
  const virtualTokens = Number(curve.virtual_token_reserves);
  const virtualQuote = lamportsToSol(curve.virtual_quote_reserves);
  if (virtualTokens <= 0 || virtualQuote <= 0) return 0;
  return (virtualQuote * tokens) / (virtualTokens + tokens);
}

// Mark multiple versus average cost, using spot price (no impact haircut).
function markMultiple(state: BotState, mint: string): number {
  const holding = state.positions.get(mint);
  if (!holding || holding.cost_lamports === 0n) return 0;
  const price = spotPrice(state, mint);
  if (price <= 0) return 0;
  const costPerToken = lamportsToSol(holding.cost_lamports) / Number(holding.token_amount);
  return costPerToken > 0 ? price / costPerToken : 0;
}

export class ChaseStrategy {
  private readonly memory = new Map<string, MintMemory>();
  private readonly episodes = new Map<string, Episode>();
  private readonly cooldownUntil = new Map<string, number>();
  private readonly lastSeedAttempt = new Map<string, number>();
  private readonly touched = new Set<string>();
  private peakEquitySol = 0;
  private firstSlot: number | null = null;
  private firstTimestamp: number | null = null;
  private latestTimestamp: number | null = null;
  private batchesSeen = 0;

  onHello(state: BotState): void {
    this.peakEquitySol = lamportsToSol(BigInt(state.hello.capital.lamports));
  }

  // -- tape bookkeeping ------------------------------------------------------

  private remember(mint: string, slot: number): MintMemory {
    let mem = this.memory.get(mint);
    if (!mem) {
      mem = {
        creator: null,
        buyers: new Set<string>(),
        buySol: 0,
        sellSol: 0,
        creatorBuySol: 0,
        creatorSellSol: 0,
        recent: [],
        snaps: [],
        peakPrice: 0,
        peakReserveSol: 0,
        lastTradeSlot: slot,
        firstSeenSlot: slot,
      };
      this.memory.set(mint, mem);
    }
    return mem;
  }

  private ingest(state: BotState, batch: Batch): void {
    if (this.firstSlot === null) this.firstSlot = batch.slot;
    for (const event of batch.events) this.ingestEvent(state, event);
    // Fills refine rung references with the prices actually paid.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled' || fill.side !== 'buy') continue;
      const episode = this.episodes.get(fill.mint);
      if (!episode) continue;
      const tokens = Number(BigInt(fill.token_amount));
      if (tokens > 0) {
        episode.lastRungPrice = lamportsToSol(BigInt(fill.quote_lamports)) / tokens;
      }
      episode.lastRungReserveSol = reserveSol(state, fill.mint);
    }
  }

  private ingestEvent(state: BotState, event: ChainEvent): void {
    const stamp = Number(event.timestamp);
    if (Number.isFinite(stamp) && stamp > 0) {
      if (this.firstTimestamp === null) this.firstTimestamp = stamp;
      if (this.latestTimestamp === null || stamp > this.latestTimestamp) {
        this.latestTimestamp = stamp;
      }
    }
    if (event.event === 'CreateEvent') {
      const mem = this.remember(event.mint, event.slot);
      mem.creator = event.creator;
      return;
    }
    if (event.event !== 'TradeEvent') return;

    const mem = this.remember(event.mint, event.slot);
    if (mem.creator === null) mem.creator = event.creator;
    const quote = BigInt(event.quote_amount || event.sol_amount || '0');
    const sol = lamportsToSol(quote);
    mem.lastTradeSlot = event.slot;
    if (event.is_buy) {
      mem.buySol += sol;
      mem.buyers.add(event.user);
      if (event.user === mem.creator) mem.creatorBuySol += sol;
    } else {
      mem.sellSol += sol;
      if (event.user === mem.creator) mem.creatorSellSol += sol;
    }
    mem.recent.push({ buy: event.is_buy, sol, slot: event.slot });
    if (mem.recent.length > 32) mem.recent.splice(0, mem.recent.length - 32);

    const reserve = lamportsToSol(BigInt(event.real_quote_reserves));
    if (reserve > mem.peakReserveSol) mem.peakReserveSol = reserve;
    const lastSnap = mem.snaps[mem.snaps.length - 1];
    if (!lastSnap || lastSnap.slot !== event.slot) {
      mem.snaps.push({ slot: event.slot, reserveSol: reserve });
    } else {
      lastSnap.reserveSol = reserve;
    }
    while (mem.snaps.length > 0 && event.slot - mem.snaps[0].slot > 900) {
      mem.snaps.shift();
    }
    if (mem.snaps.length > 300) mem.snaps.splice(0, mem.snaps.length - 300);

    const virtualTokens = Number(BigInt(event.virtual_token_reserves));
    const price =
      virtualTokens > 0
        ? lamportsToSol(BigInt(event.virtual_quote_reserves)) / virtualTokens
        : 0;
    if (price > mem.peakPrice) mem.peakPrice = price;
  }

  // -- derived readings ------------------------------------------------------

  private elapsedFraction(slot: number): number {
    let fraction = 0;
    if (this.firstTimestamp !== null && this.latestTimestamp !== null) {
      fraction = (this.latestTimestamp - this.firstTimestamp) / WINDOW_SECONDS;
    }
    if (this.firstSlot !== null) {
      const bySlots = (slot - this.firstSlot) / WINDOW_SLOTS;
      // Timestamps are the truer clock; slots only fill in when tape is quiet
      // and would otherwise freeze the window estimate.
      if (fraction <= 0) fraction = bySlots;
      else fraction = Math.max(fraction, Math.min(bySlots, fraction + 0.02));
    }
    return clamp(fraction, 0, 1);
  }

  private equitySol(state: BotState): number {
    let equity = lamportsToSol(state.cash);
    for (const mint of state.positions.keys()) equity += holdingValueSol(state, mint);
    return equity;
  }

  private governorFactor(drawdown: number): number {
    for (const [ceiling, factor] of GOVERNOR) {
      if (drawdown <= ceiling) return factor;
    }
    return 0;
  }

  private recentSellShare(mem: MintMemory): number {
    let buy = 0;
    let sell = 0;
    for (const print of mem.recent) {
      if (print.buy) buy += print.sol;
      else sell += print.sol;
    }
    const total = buy + sell;
    return total > 0 ? sell / total : 0;
  }

  private creatorDumpShare(mem: MintMemory): number {
    if (mem.creatorSellSol < 0.05) return 0;
    const creatorTotal = mem.creatorBuySol + mem.creatorSellSol;
    return creatorTotal > 0 ? mem.creatorSellSol / creatorTotal : 0;
  }

  // Reserve growth per slot over roughly the last 80 slots.
  private reserveVelocity(mem: MintMemory, slot: number): number {
    const snaps = mem.snaps;
    if (snaps.length < 2) return 0;
    const now = snaps[snaps.length - 1];
    let anchor = snaps[0];
    for (const snap of snaps) {
      if (snap.slot <= slot - 80) anchor = snap;
      else break;
    }
    const span = now.slot - anchor.slot;
    if (span < 8) return 0;
    return (now.reserveSol - anchor.reserveSol) / span;
  }

  // Candidate ranking: fast reserve growth first, then a buy-led recent
  // tape, with a preference for the 0-40 SOL reserve band where a lane-sized
  // order still moves the needle without fighting a mature curve.
  private seedScore(mem: MintMemory, reserve: number, slot: number): number {
    const velocity = this.reserveVelocity(mem, slot);
    const balance = 1 - this.recentSellShare(mem);
    let band: number;
    if (reserve <= 40) band = 0.55 + 0.45 * Math.min(1, reserve / 12);
    else band = Math.max(0.1, 1 - (reserve - 40) / 60);
    const breadthBonus = this.touched.size < BREADTH_GOAL ? 0.05 : 0;
    return velocity * 400 + balance * 0.9 + band * 0.7 + breadthBonus;
  }

  // -- order plumbing --------------------------------------------------------

  private sellOrder(
    state: BotState,
    mint: string,
    fraction: number,
    urgent: boolean,
  ): OrderInput | null {
    const holding = state.positions.get(mint);
    if (!holding || holding.token_amount === 0n) return null;
    let tokens: bigint;
    if (fraction >= 0.99) {
      tokens = holding.token_amount;
    } else {
      tokens = (holding.token_amount * BigInt(Math.round(fraction * 10_000))) / 10_000n;
      if (tokens === 0n) tokens = holding.token_amount;
      // Do not leave dust behind: a remainder worth under ~0.01 SOL goes too.
      const remainderValue = holdingValueSol(state, mint) * (1 - fraction);
      if (remainderValue < 0.01) tokens = holding.token_amount;
    }
    return {
      side: 'sell',
      mint,
      token_amount: tokens,
      max_slippage_bps: urgent ? URGENT_SELL_SLIPPAGE_BPS : SELL_SLIPPAGE_BPS,
    };
  }

  private closeEpisode(mint: string, slot: number): void {
    this.episodes.delete(mint);
    this.cooldownUntil.set(mint, slot + COOLDOWN_SLOTS);
  }

  // -- main decision pass ----------------------------------------------------

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    this.batchesSeen += 1;
    this.ingest(state, batch);
    const slot = batch.slot;
    const elapsed = this.elapsedFraction(slot);
    const equity = this.equitySol(state);
    if (equity > this.peakEquitySol) this.peakEquitySol = equity;
    const drawdown =
      this.peakEquitySol > 0 ? clamp(1 - equity / this.peakEquitySol, 0, 1) : 0;
    const sizeFactor = this.governorFactor(drawdown);
    const flattenAll = elapsed >= FLATTEN_AT || drawdown >= GOVERNOR_FLATTEN_DRAWDOWN;

    const orderCap = Math.max(1, state.hello.caps.max_orders_per_batch);
    const orders: OrderInput[] = [];
    const pendingBuys = new Set<string>();
    const pendingSells = new Set<string>();
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'buy') pendingBuys.add(pending.order.mint);
      else pendingSells.add(pending.order.mint);
    }

    // Episodes whose position vanished (sold out, completed, rejected seed)
    // are dropped; a rejected seed only earns a short retry pause.
    for (const mint of [...this.episodes.keys()]) {
      if (!state.positions.has(mint) && !pendingBuys.has(mint)) {
        this.episodes.delete(mint);
      }
    }
    // Held mints we somehow have no episode for get a fresh one anchored now.
    for (const mint of state.positions.keys()) {
      if (!this.episodes.has(mint)) {
        this.episodes.set(mint, {
          entrySlot: slot,
          lastRungSlot: slot,
          lastRungPrice: spotPrice(state, mint),
          lastRungReserveSol: reserveSol(state, mint),
          rungs: 1,
          peakMultiple: Math.max(1, markMultiple(state, mint)),
          lastProgressSlot: slot,
          banksTaken: new Set<number>(),
          boundaryBanked: false,
          trailBanked: false,
          shockBanked: false,
        });
        this.touched.add(mint);
      }
    }

    const laneSol = (equity * DEPLOY_FRACTION) / MAX_LANES;
    let spendable = state.freeCashLamports() - CASH_BUFFER_LAMPORTS;
    const txFee = state.txFeeLamports();
    const soldThisBatch = new Set<string>();

    const pushSell = (mint: string, fraction: number, urgent: boolean): boolean => {
      if (orders.length >= orderCap || pendingSells.has(mint)) return false;
      const order = this.sellOrder(state, mint, fraction, urgent);
      if (!order) return false;
      orders.push(order);
      soldThisBatch.add(mint);
      if (fraction >= 0.99) this.closeEpisode(mint, slot);
      return true;
    };

    // 1) Exits and banks, most defensive first. Sorted mints keep the pass
    //    deterministic regardless of map insertion order.
    const heldMints = [...state.positions.keys()].sort();
    for (const mint of heldMints) {
      if (orders.length >= orderCap) break;
      const episode = this.episodes.get(mint);
      const mem = this.memory.get(mint);
      const curve = state.curves.get(mint);
      if (!episode || !curve || curve.complete) continue;
      const multiple = markMultiple(state, mint);
      const reserve = reserveSol(state, mint);
      const price = spotPrice(state, mint);

      if (multiple > episode.peakMultiple) {
        episode.peakMultiple = multiple;
        episode.trailBanked = false;
        episode.shockBanked = false;
      }
      if (mem && price > 0 && price >= mem.peakPrice * 0.999) {
        episode.lastProgressSlot = slot;
      }

      if (flattenAll) {
        pushSell(mint, 1, true);
        continue;
      }
      if (reserve >= BOUNDARY_HARD_SOL) {
        pushSell(mint, 1, true);
        continue;
      }
      if (multiple > 0 && multiple <= STOP_MULTIPLE) {
        pushSell(mint, 1, true);
        continue;
      }
      if (mem && this.creatorDumpShare(mem) >= CREATOR_DUMP_EXIT) {
        pushSell(mint, 1, true);
        continue;
      }
      const reserveOffPeak =
        mem && mem.peakReserveSol > 0 ? 1 - reserve / mem.peakReserveSol : 0;
      if (reserveOffPeak >= RESERVE_DRAWDOWN_EXIT && multiple < 1.05) {
        pushSell(mint, 1, true);
        continue;
      }
      // Trailing protection on proven winners.
      if (episode.peakMultiple >= 4 && multiple <= episode.peakMultiple * (1 - TRAIL_EXIT_GIVEBACK)) {
        pushSell(mint, 1, true);
        continue;
      }
      if (
        episode.peakMultiple >= 2 &&
        !episode.trailBanked &&
        multiple <= episode.peakMultiple * (1 - TRAIL_BANK_GIVEBACK)
      ) {
        if (pushSell(mint, TRAIL_BANK_FRACTION, false)) episode.trailBanked = true;
        continue;
      }
      // Shock: reserve air-pocket while still in profit — take most off.
      if (
        !episode.shockBanked &&
        multiple > 1.05 &&
        episode.peakMultiple >= 1.5 &&
        mem &&
        mem.peakReserveSol > 0 &&
        reserve <= mem.peakReserveSol * SHOCK_RESERVE_FRACTION
      ) {
        if (pushSell(mint, SHOCK_SELL_FRACTION, true)) episode.shockBanked = true;
        continue;
      }
      if (reserve >= BOUNDARY_SOFT_SOL && !episode.boundaryBanked) {
        if (pushSell(mint, 0.5, false)) episode.boundaryBanked = true;
        continue;
      }
      // Bank ladder: one slice per batch, highest rung reached wins, and
      // every rung at or below the current multiple is marked as taken.
      let bankFraction = 0;
      for (const [level, fraction] of BANK_LADDER) {
        if (multiple >= level && !episode.banksTaken.has(level)) {
          bankFraction = Math.max(bankFraction, fraction);
        }
      }
      if (bankFraction > 0) {
        if (pushSell(mint, bankFraction, false)) {
          for (const [level] of BANK_LADDER) {
            if (multiple >= level) episode.banksTaken.add(level);
          }
        }
        continue;
      }
      // Dead money and stalls free the lane for a fresher curve.
      const age = slot - episode.entrySlot;
      if (age >= DEAD_MONEY_SLOTS && multiple >= 0.9 && multiple <= 1.15) {
        pushSell(mint, 1, false);
        continue;
      }
      const stallLimit = multiple < 1 ? STALL_SLOTS_LOSING : STALL_SLOTS;
      if (slot - episode.lastProgressSlot >= stallLimit && multiple < 2) {
        pushSell(mint, 1, false);
        continue;
      }
    }

    if (flattenAll || sizeFactor <= 0 || equity <= 0) {
      this.prune(slot, state);
      return orders;
    }

    const tryBuy = (mint: string, wantedSol: number): bigint => {
      if (orders.length >= orderCap) return 0n;
      const perMintRoom = equity * PER_MINT_CAP - holdingValueSol(state, mint);
      const cappedSol = Math.min(wantedSol, perMintRoom);
      let lamports = solToLamports(cappedSol);
      const harnessCap = state.maxBuyLamports(mint);
      if (lamports > harnessCap) lamports = harnessCap;
      const affordable = spendable - txFee;
      if (lamports > affordable) lamports = affordable;
      if (lamports < solToLamports(0.03)) return 0n;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: lamports,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      spendable -= lamports + txFee;
      return lamports;
    };

    // 2) Pyramid and dip adds into lanes already open.
    if (elapsed < ADD_UNTIL) {
      for (const mint of heldMints) {
        if (orders.length >= orderCap) break;
        if (soldThisBatch.has(mint) || pendingBuys.has(mint) || pendingSells.has(mint)) continue;
        const episode = this.episodes.get(mint);
        const mem = this.memory.get(mint);
        const curve = state.curves.get(mint);
        if (!episode || !mem || !curve || curve.complete) continue;
        if (episode.rungs >= MAX_RUNGS) continue;
        if (slot - episode.lastRungSlot < RUNG_MIN_GAP_SLOTS) continue;
        if (slot - mem.lastTradeSlot > SEED_MAX_TAPE_AGE_SLOTS) continue;
        const multiple = markMultiple(state, mint);
        const reserve = reserveSol(state, mint);
        const price = spotPrice(state, mint);
        if (price <= 0 || reserve < SEED_MIN_RESERVE_SOL) continue;
        if (this.creatorDumpShare(mem) >= CREATOR_DUMP_EXIT) continue;

        const rising =
          (episode.lastRungPrice > 0 && price >= episode.lastRungPrice * RUNG_PRICE_TRIGGER) ||
          (episode.lastRungReserveSol > 0 &&
            reserve >= episode.lastRungReserveSol * RUNG_RESERVE_TRIGGER);
        const dipping =
          multiple > STOP_MULTIPLE &&
          multiple < 1 &&
          mem.peakReserveSol > 0 &&
          reserve >= mem.peakReserveSol * DIP_MIN_RESERVE_FRACTION &&
          this.recentSellShare(mem) <= 0.45;

        let wantedSol = 0;
        if (rising && multiple >= 0.9) {
          const laneFraction = clamp(
            RUNG_MIN_LANE + 0.28 * Math.max(0, multiple - 1) + 0.04 * episode.rungs,
            RUNG_MIN_LANE,
            RUNG_MAX_LANE,
          );
          wantedSol = laneSol * laneFraction * sizeFactor;
        } else if (dipping && slot - episode.lastRungSlot >= 24) {
          wantedSol = laneSol * DIP_ADD_LANE * sizeFactor;
        }
        if (wantedSol <= 0) continue;
        wantedSol = Math.min(wantedSol, reserve * 0.35);
        const spent = tryBuy(mint, wantedSol);
        if (spent > 0n) {
          episode.rungs += 1;
          episode.lastRungSlot = slot;
          episode.lastRungPrice = price;
          episode.lastRungReserveSol = reserve;
        }
      }
    }

    // 3) Seed new lanes from the best-scoring qualifying curves.
    if (elapsed < SEED_UNTIL) {
      const laneLimit = Math.min(MAX_LANES, state.hello.caps.max_open_positions);
      let committed = state.committedPositionCount();
      // Positions sold in full this batch free their lane next batch; the
      // harness still counts them now, so committed is left as reported.
      const candidates: Array<{ mint: string; score: number; reserve: number }> = [];
      for (const [mint, mem] of this.memory) {
        if (state.positions.has(mint) || pendingBuys.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete || curve.trades < SEED_MIN_TRADES) continue;
        if ((this.cooldownUntil.get(mint) ?? 0) > slot) continue;
        if (slot - (this.lastSeedAttempt.get(mint) ?? -10_000) < 20) continue;
        if (slot - mem.lastTradeSlot > SEED_MAX_TAPE_AGE_SLOTS) continue;
        const reserve = reserveSol(state, mint);
        if (reserve < SEED_MIN_RESERVE_SOL) continue;
        if (mem.buyers.size < SEED_MIN_BUYERS) continue;
        const tapeTotal = mem.buySol + mem.sellSol;
        if (tapeTotal <= 0 || mem.sellSol / tapeTotal > SEED_MAX_SELL_SHARE) continue;
        if (this.recentSellShare(mem) > SEED_MAX_RECENT_SELL_SHARE) continue;
        const price = spotPrice(state, mint);
        if (price <= 0 || mem.peakPrice <= 0) continue;
        if (price < mem.peakPrice * SEED_MIN_PEAK_FRACTION) continue;
        if (this.creatorDumpShare(mem) > SEED_MAX_CREATOR_DUMP) continue;
        candidates.push({ mint, score: this.seedScore(mem, reserve, slot), reserve });
      }
      candidates.sort((a, b) =>
        b.score !== a.score ? b.score - a.score : a.mint < b.mint ? -1 : 1,
      );

      for (const candidate of candidates) {
        if (orders.length >= orderCap || committed >= laneLimit) break;
        const wantedSol = Math.min(
          Math.max(laneSol * SEED_LANE_FRACTION * sizeFactor, SEED_FLOOR_SOL * sizeFactor),
          candidate.reserve * SEED_RESERVE_CAP,
        );
        const spent = tryBuy(candidate.mint, wantedSol);
        this.lastSeedAttempt.set(candidate.mint, slot);
        if (spent <= 0n) continue;
        committed += 1;
        this.touched.add(candidate.mint);
        this.episodes.set(candidate.mint, {
          entrySlot: slot,
          lastRungSlot: slot,
          lastRungPrice: spotPrice(state, candidate.mint),
          lastRungReserveSol: candidate.reserve,
          rungs: 1,
          peakMultiple: 1,
          lastProgressSlot: slot,
          banksTaken: new Set<number>(),
          boundaryBanked: false,
          trailBanked: false,
          shockBanked: false,
        });
      }
    }

    this.prune(slot, state);
    return orders;
  }

  // Forget stale curves we neither hold nor watch, so memory stays bounded
  // over a six-hour tape. Held and recently traded mints are always kept.
  private prune(slot: number, state: BotState): void {
    if (this.batchesSeen % 400 !== 0) return;
    for (const [mint, mem] of this.memory) {
      if (state.positions.has(mint) || this.episodes.has(mint)) continue;
      if (slot - mem.lastTradeSlot > 3000) this.memory.delete(mint);
    }
  }
}

export function createStrategy(): ChaseStrategy {
  return new ChaseStrategy();
}

export { LAMPORTS_PER_SOL };
