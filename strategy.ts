// pump-dec13 chase5: timid-plus.
//
// Measured basis on this replay (about 10 SOL start): a timid quality-gated
// variant was the only positive (+0.147 SOL, 124 fills, 38 mints, 4.85%
// drawdown, roughly 0.236 SOL of implied fees), while an aggressive variant
// lost 3.74 SOL and a fee-aware middle variant lost 0.226 SOL. Chase5 keeps
// the timid entry gate and risk shape exactly, and scales only the deployment
// of that proven edge: bigger seeds, more pyramid rungs on confirmed winners,
// wider breadth, later window use, and tighter buy slippage to cut fee drag.
// Deterministic: no clock, no randomness, no network; slot numbers only.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const LANES = 28;
const DEPLOY_FRAC = 0.96;
const PER_MINT_CAP_FRAC = 0.26;
const BREADTH_TARGET = 38;
const BUFFER_LAMPORTS = 15_000_000n; // 0.015 SOL kept back from every buy plan
const TOTAL_SLOTS = 54_000; // six hours at roughly 0.4s per slot
const SEED_UNTIL = 0.93;
const ADD_UNTIL = 0.955;
const FLATTEN_AT = 0.975;
const BUY_SLIPPAGE_BPS = 1200;
const SELL_SLIPPAGE_BPS = 1500;
const COOLDOWN_SLOTS = 90;
const MAX_BUYS_PER_BATCH = 6;

interface RecentTrade {
  slot: number;
  isBuy: boolean;
  quote: number; // SOL
  creatorSell: boolean;
}

interface Tape {
  mint: string;
  creator: string | null;
  buyers: Set<string>;
  trades: number;
  buyQuote: number; // SOL
  sellQuote: number; // SOL
  creatorSellQuote: number; // SOL
  firstSlot: number;
  lastTradeSlot: number;
  peakPrice: number;
  peakReserve: number; // SOL
  reserve: number; // SOL, latest
  price: number; // lamports per raw token unit
  recent: RecentTrade[];
  snapshots: { slot: number; reserve: number }[];
}

interface HoldingMeta {
  entrySlot: number;
  peakMultiple: number;
  peakReserve: number;
  lastAddSlot: number;
  lastAddPrice: number;
  lastAddReserve: number;
  rungs: number;
  banksDone: Set<number>;
  boundaryDone: boolean;
  trailingDone: boolean;
  lastSellSlot: number;
}

interface OrderNote {
  mint: string;
  kind: 'seed' | 'add' | 'sell' | 'exit';
}

const BANK_RUNGS: { multiple: number; fraction: number }[] = [
  { multiple: 1.8, fraction: 0.3 },
  { multiple: 3, fraction: 0.35 },
  { multiple: 5, fraction: 0.45 },
  { multiple: 8, fraction: 0.55 },
];

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

export function createStrategy() {
  const tapes = new Map<string, Tape>();
  const metas = new Map<string, HoldingMeta>();
  const cooldownUntil = new Map<string, number>();
  const orderNotes = new Map<string, OrderNote>();
  const seededMints = new Set<string>();
  const watch = new Map<string, number>(); // mint -> last slot worth re-checking
  let startSlot: number | null = null;
  let peakEquity = 0;
  let orderCounter = 0;

  function tapeFor(mint: string, slot: number): Tape {
    let t = tapes.get(mint);
    if (!t) {
      t = {
        mint,
        creator: null,
        buyers: new Set(),
        trades: 0,
        buyQuote: 0,
        sellQuote: 0,
        creatorSellQuote: 0,
        firstSlot: slot,
        lastTradeSlot: slot,
        peakPrice: 0,
        peakReserve: 0,
        reserve: 0,
        price: 0,
        recent: [],
        snapshots: [],
      };
      tapes.set(mint, t);
    }
    return t;
  }

  function ingest(batch: Batch): Set<string> {
    const changed = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const t = tapeFor(e.mint, e.slot);
        t.creator = e.creator;
        t.price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (t.price > t.peakPrice) t.peakPrice = t.price;
      } else if (e.event === 'TradeEvent') {
        const t = tapeFor(e.mint, e.slot);
        if (!t.creator) t.creator = e.creator;
        const quote = Number(BigInt(e.quote_amount)) / SOL;
        const creatorSell = !e.is_buy && e.user === e.creator;
        t.trades += 1;
        t.lastTradeSlot = e.slot;
        if (e.is_buy) {
          t.buyers.add(e.user);
          t.buyQuote += quote;
        } else {
          t.sellQuote += quote;
          if (creatorSell) t.creatorSellQuote += quote;
        }
        t.reserve = Number(BigInt(e.real_quote_reserves)) / SOL;
        if (t.reserve > t.peakReserve) t.peakReserve = t.reserve;
        t.price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (t.price > t.peakPrice) t.peakPrice = t.price;
        t.recent.push({ slot: e.slot, isBuy: e.is_buy, quote, creatorSell });
        if (t.recent.length > 24) t.recent.splice(0, t.recent.length - 24);
        const lastSnap = t.snapshots[t.snapshots.length - 1];
        if (!lastSnap || e.slot - lastSnap.slot >= 25) {
          t.snapshots.push({ slot: e.slot, reserve: t.reserve });
          if (t.snapshots.length > 40) t.snapshots.splice(0, t.snapshots.length - 40);
        }
        changed.add(e.mint);
      }
    }
    return changed;
  }

  function sellShare(t: Tape): number {
    const total = t.buyQuote + t.sellQuote;
    return total > 0 ? t.sellQuote / total : 1;
  }

  function recentSellShare(t: Tape): number {
    let buy = 0;
    let sell = 0;
    for (const r of t.recent) {
      if (r.isBuy) buy += r.quote;
      else sell += r.quote;
    }
    return buy + sell > 0 ? sell / (buy + sell) : 1;
  }

  function creatorDumpShare(t: Tape): number {
    const base = Math.max(t.peakReserve, t.reserve, 0.001);
    return t.creatorSellQuote / base;
  }

  function reserveVelocity(t: Tape, slot: number): number {
    // SOL of reserve gained per 100 slots, measured over the last ~200 slots.
    let old: { slot: number; reserve: number } | null = null;
    for (const s of t.snapshots) {
      if (s.slot <= slot - 50) old = s;
      else break;
    }
    if (!old || slot - old.slot < 25) {
      const age = Math.max(1, slot - t.firstSlot);
      return (t.reserve / age) * 100;
    }
    return ((t.reserve - old.reserve) / (slot - old.slot)) * 100;
  }

  // The timid gate, unchanged: this exact quality bar is the only measured
  // positive edge, so deployment scales around it, never through it.
  function passesGate(t: Tape, slot: number): boolean {
    if (t.reserve < 3) return false;
    if (t.reserve > 80) return false;
    if (t.buyers.size < 6) return false;
    if (t.trades < 8) return false;
    if (sellShare(t) > 0.38) return false;
    if (recentSellShare(t) > 0.4) return false;
    if (t.peakPrice <= 0 || t.price < 0.86 * t.peakPrice) return false;
    if (creatorDumpShare(t) > 0.15) return false;
    if (slot - t.lastTradeSlot > 400) return false;
    return true;
  }

  function score(t: Tape, slot: number): number {
    const velocity = reserveVelocity(t, slot);
    // Reserve band: full marks inside 3-40 SOL, fading outside it.
    const band =
      t.reserve <= 40
        ? clamp((t.reserve - 3) / 12, 0, 1)
        : clamp(1 - (t.reserve - 40) / 45, 0, 1);
    const buyLed = 1 - sellShare(t);
    const recentBuyLed = 1 - recentSellShare(t);
    const nearPeak = t.peakPrice > 0 ? clamp(t.price / t.peakPrice, 0, 1) : 0;
    const breadth = clamp(t.buyers.size / 18, 0, 1);
    const pace = clamp(velocity / 1.5, -1, 1);
    const dumpPenalty = clamp(creatorDumpShare(t) / 0.15, 0, 1);
    return (
      2.2 * pace +
      1.6 * band +
      1.4 * buyLed +
      1.2 * recentBuyLed +
      1.0 * nearPeak +
      0.8 * breadth -
      1.5 * dumpPenalty
    );
  }

  function positionValue(state: BotState, mint: string): number {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (!pos || !curve || curve.virtual_token_reserves <= 0n) return 0;
    const tokens = Number(pos.token_amount);
    const vq = Number(curve.virtual_quote_reserves);
    const vt = Number(curve.virtual_token_reserves);
    // Bonding-curve sell proceeds before fees: tokens * vq / (vt + tokens).
    return (tokens * vq) / (vt + tokens);
  }

  function equityLamports(state: BotState): number {
    let total = Number(state.cash);
    for (const mint of state.positions.keys()) total += positionValue(state, mint);
    return total;
  }

  function governorScale(drawdown: number): number {
    if (drawdown <= 0.24) return 1;
    if (drawdown <= 0.32) return 0.6;
    if (drawdown <= 0.4) return 0.25;
    return 0;
  }

  function nextId(): string {
    orderCounter += 1;
    return `c5-${orderCounter}`;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (startSlot === null) startSlot = slot;
    const elapsed = clamp((slot - startSlot) / TOTAL_SLOTS, 0, 1);

    // Learn from fills: a refused buy cools the mint down instead of paying
    // to retry into the same wall.
    for (const f of batch.fills) {
      const note = orderNotes.get(f.client_id);
      if (!note) continue;
      orderNotes.delete(f.client_id);
      if (f.status !== 'filled' && (note.kind === 'seed' || note.kind === 'add')) {
        cooldownUntil.set(note.mint, slot + 60);
        const meta = metas.get(note.mint);
        if (meta && note.kind === 'add' && meta.rungs > 0) meta.rungs -= 1;
      }
      if (f.status !== 'filled' && note.kind === 'sell') {
        const meta = metas.get(note.mint);
        if (meta) meta.lastSellSlot = slot;
      }
    }

    const changed = ingest(batch);

    const equity = equityLamports(state);
    if (equity > peakEquity) peakEquity = equity;
    const drawdown = peakEquity > 0 ? clamp(1 - equity / peakEquity, 0, 1) : 0;
    const scale = governorScale(drawdown);
    const flattenAll = elapsed >= FLATTEN_AT || drawdown >= 0.44;
    const lane = (DEPLOY_FRAC * equity) / LANES;

    const orders: OrderInput[] = [];
    const orderCap = Math.max(0, state.hello.caps.max_orders_per_batch);
    const pendingBuyMints = new Set<string>();
    const pendingSellMints = new Set<string>();
    let pendingBuyLamports = 0;
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') {
        pendingBuyMints.add(p.order.mint);
        pendingBuyLamports += Number(BigInt(p.order.quote_lamports));
      } else {
        pendingSellMints.add(p.order.mint);
      }
    }

    const pushSell = (mint: string, fraction: number, exit: boolean): boolean => {
      const pos = state.positions.get(mint);
      if (!pos || pendingSellMints.has(mint) || orders.length >= orderCap) return false;
      const tokens = pos.token_amount;
      let amount = fraction >= 0.99 ? tokens : (tokens * BigInt(Math.round(fraction * 1000))) / 1000n;
      if (amount <= 0n) return false;
      // Dust remainder: take it all rather than pay another fee later.
      if (amount < tokens && positionValue(state, mint) * (1 - fraction) < 0.02 * SOL) amount = tokens;
      const id = nextId();
      orders.push({ side: 'sell', client_id: id, mint, token_amount: amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      orderNotes.set(id, { mint, kind: exit || amount === tokens ? 'exit' : 'sell' });
      pendingSellMints.add(mint);
      const meta = metas.get(mint);
      if (meta) meta.lastSellSlot = slot;
      if (amount === tokens) cooldownUntil.set(mint, slot + COOLDOWN_SLOTS);
      return true;
    };

    // ---- exits and banks first: they free cash and cap fee bleed ----
    const heldMints = [...state.positions.keys()].sort();
    for (const mint of heldMints) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (!pos || !curve || curve.complete) continue;
      const t = tapeFor(mint, slot);
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price > 0) {
        t.price = price;
        if (price > t.peakPrice) t.peakPrice = price;
      }
      const reserve = Number(curve.real_quote_reserves) / SOL;
      t.reserve = reserve;
      if (reserve > t.peakReserve) t.peakReserve = reserve;

      let meta = metas.get(mint);
      if (!meta) {
        meta = {
          entrySlot: slot,
          peakMultiple: 1,
          peakReserve: reserve,
          lastAddSlot: slot,
          lastAddPrice: price,
          lastAddReserve: reserve,
          rungs: 0,
          banksDone: new Set(),
          boundaryDone: false,
          trailingDone: false,
          lastSellSlot: -1000,
        };
        metas.set(mint, meta);
        seededMints.add(mint);
      }
      if (reserve > meta.peakReserve) meta.peakReserve = reserve;

      const avgCost = Number(pos.cost_lamports) / Math.max(1, Number(pos.token_amount));
      const multiple = avgCost > 0 && price > 0 ? price / avgCost : 1;
      if (multiple > meta.peakMultiple) {
        meta.peakMultiple = multiple;
        meta.trailingDone = false;
      }
      const age = slot - meta.entrySlot;
      const tapeAge = slot - t.lastTradeSlot;

      if (flattenAll) {
        pushSell(mint, 1, true);
        continue;
      }
      // Hard cuts.
      if (multiple <= 0.74) { pushSell(mint, 1, true); continue; } // stop -26%
      if (creatorDumpShare(t) > 0.22) { pushSell(mint, 1, true); continue; }
      if (meta.peakReserve > 0 && reserve <= 0.82 * meta.peakReserve && multiple < 1.1) {
        pushSell(mint, 1, true); continue; // reserve drawdown 18% while not winning
      }
      if (age > 600 && meta.peakMultiple < 1.25 && multiple < 1.15) {
        pushSell(mint, 1, true); continue; // stall: 600 slots, never really moved
      }
      if (tapeAge > 450 && multiple < 1.2) {
        pushSell(mint, 1, true); continue; // dead tape for 450 slots
      }
      // Trailing give-back banks.
      if (meta.peakMultiple >= 4 && multiple <= 0.5 * meta.peakMultiple) {
        pushSell(mint, 1, true); continue;
      }
      if (meta.peakMultiple >= 2 && !meta.trailingDone && multiple <= 0.58 * meta.peakMultiple) {
        if (pushSell(mint, 0.65, false)) meta.trailingDone = true;
        continue;
      }
      // Graduation boundary.
      if (reserve >= 78) { pushSell(mint, 1, true); continue; }
      if (reserve >= 70 && !meta.boundaryDone) {
        if (pushSell(mint, 0.6, false)) meta.boundaryDone = true;
        continue;
      }
      // Profit banks, one rung per batch at most.
      for (const rung of BANK_RUNGS) {
        if (multiple >= rung.multiple && !meta.banksDone.has(rung.multiple)) {
          if (pushSell(mint, rung.fraction, false)) meta.banksDone.add(rung.multiple);
          break;
        }
      }
    }
    // Drop meta for positions that are gone.
    for (const mint of [...metas.keys()]) {
      if (!state.positions.has(mint) && !pendingBuyMints.has(mint)) metas.delete(mint);
    }

    if (flattenAll || scale <= 0 || orders.length >= orderCap) return orders;

    // ---- buys: pyramid winners first, then fresh seeds ----
    let freeCash = Number(state.freeCashLamports() - BUFFER_LAMPORTS);
    // Deployment ceiling: committed value may not pass the governed share.
    let committed = pendingBuyLamports;
    for (const mint of state.positions.keys()) committed += positionValue(state, mint);
    let deployRoom = DEPLOY_FRAC * scale * equity - committed;
    let buys = 0;

    const tryBuy = (mint: string, want: number, minAmount: number, kind: 'seed' | 'add'): boolean => {
      if (buys >= MAX_BUYS_PER_BATCH || orders.length >= orderCap) return false;
      if (pendingBuyMints.has(mint) || pendingSellMints.has(mint)) return false;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) return false;
      const pos = state.positions.get(mint);
      const heldCost = pos ? Number(pos.cost_lamports) : 0;
      const capRoom = PER_MINT_CAP_FRAC * equity - heldCost;
      const maxBuy = Number(state.maxBuyLamports(mint));
      const amount = Math.floor(Math.min(want, freeCash, deployRoom, capRoom, 0.98 * maxBuy));
      if (amount < minAmount || amount <= 0) return false;
      const id = nextId();
      orders.push({
        side: 'buy',
        client_id: id,
        mint,
        quote_lamports: BigInt(amount),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      orderNotes.set(id, { mint, kind });
      pendingBuyMints.add(mint);
      freeCash -= amount;
      deployRoom -= amount;
      buys += 1;
      return true;
    };

    // Pyramid: only into profit, only on fresh strength, never dip-adds.
    if (elapsed <= ADD_UNTIL) {
      const addCandidates: { mint: string; multiple: number }[] = [];
      for (const mint of heldMints) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        const meta = metas.get(mint);
        if (!pos || !curve || !meta || curve.complete) continue;
        if (meta.rungs >= 10) continue;
        if (slot - meta.lastAddSlot < 18) continue;
        if (pendingSellMints.has(mint)) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const avgCost = Number(pos.cost_lamports) / Math.max(1, Number(pos.token_amount));
        const multiple = avgCost > 0 && price > 0 ? price / avgCost : 1;
        if (multiple <= 1.02) continue; // in profit only
        const reserve = Number(curve.real_quote_reserves) / SOL;
        const priceTrigger = meta.lastAddPrice > 0 && price >= 1.06 * meta.lastAddPrice;
        const reserveTrigger = meta.lastAddReserve > 0 && reserve >= 1.1 * meta.lastAddReserve;
        if (!priceTrigger && !reserveTrigger) continue;
        addCandidates.push({ mint, multiple });
      }
      addCandidates.sort((a, b) => b.multiple - a.multiple || (a.mint < b.mint ? -1 : 1));
      for (const c of addCandidates) {
        const meta = metas.get(c.mint);
        if (!meta) continue;
        const rungFrac = clamp(0.5 + 0.15 * (c.multiple - 1), 0.5, 1.1);
        const want = rungFrac * lane * scale;
        if (tryBuy(c.mint, want, 0.12 * SOL, 'add')) {
          const curve = state.curves.get(c.mint);
          meta.rungs += 1;
          meta.lastAddSlot = slot;
          if (curve) {
            meta.lastAddPrice = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
            meta.lastAddReserve = Number(curve.real_quote_reserves) / SOL;
          }
        }
      }
    }

    // Seeds: gate first, score second. Past the breadth target the bar rises
    // instead of closing, so a late standout can still earn a lane.
    const openRoom = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (elapsed <= SEED_UNTIL && buys < MAX_BUYS_PER_BATCH && openRoom > 0) {
      for (const mint of changed) {
        const t = tapes.get(mint);
        if (t && passesGate(t, slot)) watch.set(mint, slot + 400);
      }
      const consider = new Set<string>(changed);
      if (slot % 25 === 0) for (const mint of watch.keys()) consider.add(mint);
      const candidates: { mint: string; s: number }[] = [];
      for (const mint of consider) {
        if (state.positions.has(mint) || pendingBuyMints.has(mint)) continue;
        if ((cooldownUntil.get(mint) ?? -1) > slot) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const t = tapes.get(mint);
        if (!t || !passesGate(t, slot)) continue;
        const s = score(t, slot);
        if (seededMints.size >= BREADTH_TARGET && s < 3.4) continue;
        candidates.push({ mint, s });
      }
      candidates.sort((a, b) => b.s - a.s || (a.mint < b.mint ? -1 : 1));
      let seedsPlaced = 0;
      for (const c of candidates) {
        if (buys >= MAX_BUYS_PER_BATCH || seedsPlaced >= openRoom) break;
        const t = tapes.get(c.mint);
        if (!t) continue;
        const want = Math.min(0.8 * lane * scale, 0.2 * t.reserve * SOL);
        const floored = Math.max(want, Math.min(0.22 * SOL, 0.2 * t.reserve * SOL));
        if (tryBuy(c.mint, floored, 0.22 * SOL, 'seed')) {
          seedsPlaced += 1;
          seededMints.add(c.mint);
          watch.delete(c.mint);
          if (!metas.has(c.mint)) {
            metas.set(c.mint, {
              entrySlot: slot,
              peakMultiple: 1,
              peakReserve: t.reserve,
              lastAddSlot: slot,
              lastAddPrice: t.price,
              lastAddReserve: t.reserve,
              rungs: 0,
              banksDone: new Set(),
              boundaryDone: false,
              trailingDone: false,
              lastSellSlot: -1000,
            });
          }
        }
      }
      // Prune stale watch entries so re-checks stay cheap.
      if (slot % 200 === 0) {
        for (const [mint, until] of [...watch.entries()]) {
          if (until < slot) watch.delete(mint);
        }
      }
    }

    return orders;
  }

  return { onBatch };
}
