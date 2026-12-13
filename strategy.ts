// Selective momentum + pyramid + trail for agent-fun/replay/v2.
//
// Idea: on a pump.fun bonding curve the quote price moves with the square
// of virtual quote reserves, and a curve that completes ends near 85 SOL
// of real reserve. Riding a proven curve from ~15-30 SOL of real reserve
// toward completion is therefore a multi-x move, while a fresh curve with
// no demand is usually a rug. So this bot only opens where demand is
// already proven on the tape (many distinct buyers, buy volume dominating
// sell volume, reserve sitting at its peak, creator not dumping), builds
// size in slices across consecutive batches (the per-reply buy cap is a
// small share of real reserve), banks most of the position into strength,
// and lets a runner trail behind a reserve-drawdown exit.
//
// Guardrails are engineered, not hoped for:
//  - Breadth: a cheap probe tier round-trips 0.012 SOL on liquid coins
//    until 28 distinct coins have traded, covering the >=20 coin /
//    >=0.01 SOL round-trip rule even if no pyramid candidate appears.
//  - Drawdown: at most 3 pyramid positions, each targeted at 38% of
//    equity, a 12% value stop, a 3.5% reserve-drawdown exit and an equity
//    governor that halves then halts new risk. Three simultaneous stops
//    cost roughly 3 x 0.38 x 0.12 = 13.7% of equity, far inside 50%.
//  - End of window: slot-count based (no clock). New pyramid opens stop
//    late in the 6h window and everything flattens near the end so gains
//    are realised in cash, not left as marks.
//
// Deterministic: no clock, no environment, no randomness; every map is
// insertion ordered and every sort has a total order.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Tuning {
  openMinRq: number; // SOL real reserve needed to open a pyramid
  openMaxRq: number; // above this the remaining upside is too thin
  minBuyers: number; // distinct buyers proving broad demand
  maxSellShare: number; // sell volume / total volume ceiling at entry
  peakFrac: number; // reserve must sit within this fraction of its peak
  equityFrac: number; // target cost per pyramid as a share of equity
  reserveFrac: number; // target cost ceiling as a share of real reserve
  maxPyramids: number; // concurrent pyramid positions
  harvestRq: number; // flatten at/above this reserve, before completion
  shockShare: number; // one sell >= this share of reserve -> flatten
  trailDd: number; // reserve fall from peak -> flatten (the trail)
  stallSlots: number; // slots without a fresh reserve peak -> flatten
  valueStop: number; // estimated value < cost*(1-this) -> flatten
  bankAt: number; // bank a slice when value >= cost*bankAt
  bankShare: number; // token share sold per bank event
  probeCoins: number; // distinct coins the probe tier aims to cover
  probeSol: number; // probe buy size, above the 0.01 SOL floor
  governorDd: number; // equity drawdown that halts new pyramid opens
  windowSlots: number; // 6h at ~400ms slots
}

export const TUNING: Tuning = {
  openMinRq: 15,
  openMaxRq: 62,
  minBuyers: 12,
  maxSellShare: 0.12,
  peakFrac: 0.94,
  equityFrac: 0.38,
  reserveFrac: 0.22,
  maxPyramids: 3,
  harvestRq: 74,
  shockShare: 0.07,
  trailDd: 0.035,
  stallSlots: 900,
  valueStop: 0.12,
  bankAt: 1.35,
  bankShare: 0.6,
  probeCoins: 28,
  probeSol: 0.012,
  governorDd: 0.12,
  windowSlots: 54000,
};

const LAMPORTS = 1e9;
const MIN_BUY = 10_000_000n; // 0.01 SOL round-trip floor

interface Tape {
  creator: string;
  sawCreate: boolean;
  creatorDumped: boolean;
  buyers: Set<string>;
  buySol: number;
  sellSol: number;
  peakRq: number;
  peakSlot: number;
  lastRq: number;
  shockSlot: number;
  complete: boolean;
  isProbe: boolean;
  banked: boolean;
  leaving: boolean; // flatten in slices until flat; never re-enter
}

export function makeStrategy(t: Tuning) {
  const tape = new Map<string, Tape>();
  const tradedCoins = new Set<string>();
  let firstSlot = -1;
  let peakEquity = 0;

  const view = (mint: string, slot: number): Tape => {
    let v = tape.get(mint);
    if (v === undefined) {
      v = {
        creator: '', sawCreate: false, creatorDumped: false,
        buyers: new Set(), buySol: 0, sellSol: 0,
        peakRq: 0, peakSlot: slot, lastRq: 0, shockSlot: -1,
        complete: false, isProbe: false, banked: false, leaving: false,
      };
      tape.set(mint, v);
    }
    return v;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (firstSlot < 0) firstSlot = slot;
      const elapsed = slot - firstSlot;
      for (const f of batch.fills) if (f.status === 'filled') tradedCoins.add(f.mint);

      // Fold the tape: per-coin demand features from this batch's events.
      const touched: string[] = [];
      const seenNow = new Set<string>();
      for (const e of batch.events) {
        const v = view(e.mint, slot);
        if (!seenNow.has(e.mint)) { seenNow.add(e.mint); touched.push(e.mint); }
        if (e.event === 'CreateEvent') {
          v.creator = e.creator;
          v.sawCreate = true;
        } else if (e.event === 'TradeEvent') {
          const rq = Number(BigInt(e.real_quote_reserves)) / LAMPORTS;
          const amt = Number(BigInt(e.quote_amount)) / LAMPORTS;
          if (e.is_buy) {
            v.buyers.add(e.user);
            v.buySol += amt;
          } else {
            v.sellSol += amt;
            if (e.user === v.creator && amt > 0.05) v.creatorDumped = true;
            if (rq > 1 && amt >= t.shockShare * rq) v.shockSlot = slot;
          }
          v.lastRq = rq;
          if (rq > v.peakRq) { v.peakRq = rq; v.peakSlot = slot; }
        } else {
          v.complete = true;
        }
      }

      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const txFee = state.txFeeLamports();
      let free = state.freeCashLamports();
      const sellPending = new Set<string>();
      const buyPending = new Set<string>();
      const buyPendingSol = new Map<string, number>();
      for (const p of state.pending.values()) {
        if (p.order.side === 'sell') sellPending.add(p.order.mint);
        else {
          buyPending.add(p.order.mint);
          buyPendingSol.set(p.order.mint,
            (buyPendingSol.get(p.order.mint) ?? 0) + Number(BigInt(p.order.quote_lamports)) / LAMPORTS);
        }
      }

      // Equity at cost (conservative) drives sizing and the governor.
      let equity = Number(state.cash) / LAMPORTS;
      for (const h of state.positions.values()) equity += Number(h.cost_lamports) / LAMPORTS;
      if (equity > peakEquity) peakEquity = equity;
      const equityDd = peakEquity > 0 ? 1 - equity / peakEquity : 0;
      const riskScale = equityDd > t.governorDd ? 0 : equityDd > t.governorDd / 2 ? 0.5 : 1;
      const lateWindow = elapsed > t.windowSlots * 0.85;
      const finalWindow = elapsed > t.windowSlots * 0.96;

      // Mark-to-curve estimate of a holding, haircut for fees and impact:
      // selling x tokens into (vq, vt) returns about x*vq/(vt+x).
      const markValue = (mint: string): number => {
        const h = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (!h || !curve || curve.virtual_token_reserves === 0n) return 0;
        const tokens = Number(h.token_amount);
        const vq = Number(curve.virtual_quote_reserves) / LAMPORTS;
        const vt = Number(curve.virtual_token_reserves);
        return (tokens * vq) / (vt + tokens) * 0.9875;
      };

      // ---- Exits first, so cash and slots free up before new risk.
      let pyramidsHeld = 0;
      for (const [mint, h] of state.positions) {
        const v = tape.get(mint);
        if (v && !v.isProbe) pyramidsHeld++;
        if (sellPending.has(mint) || orders.length >= orderCap) continue;
        const curve = state.curves.get(mint);
        if (curve?.complete) continue;
        const rq = Math.max(v?.lastRq ?? 0, Number(curve?.real_quote_reserves ?? 0n) / LAMPORTS);
        const cost = Number(h.cost_lamports) / LAMPORTS;
        const value = markValue(mint);

        let flatten = v?.leaving === true || finalWindow;
        if (v?.isProbe) flatten = true; // probes round-trip at once
        else if (rq >= t.harvestRq) flatten = true;
        else if (v && v.shockSlot >= 0 && slot - v.shockSlot <= 2) flatten = true;
        else if (v && v.peakRq > 0 && rq < v.peakRq * (1 - t.trailDd)) flatten = true;
        else if (v && slot - v.peakSlot > t.stallSlots) flatten = true;
        else if (cost > 0.02 && value < cost * (1 - t.valueStop)) flatten = true;

        if (flatten) {
          // Slice big exits: a sell quoting more than the reserve can
          // return is refused whole, so cap each slice near 45% of the
          // reserve and keep slicing on later batches until flat.
          let tokens = h.token_amount;
          const sliceCapSol = rq * 0.45;
          if (value > sliceCapSol && value > 0 && sliceCapSol > 0) {
            const shareBps = BigInt(Math.max(1, Math.floor((sliceCapSol / value) * 10000)));
            tokens = (h.token_amount * shareBps) / 10000n;
            if (tokens === 0n) tokens = h.token_amount / 100n + 1n;
          }
          orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 9000 });
          free -= txFee;
          if (v) {
            v.leaving = true;
            if (!v.isProbe && tokens === h.token_amount) pyramidsHeld--;
          }
          continue;
        }

        // Banked harvest: realise most of a winner, trail the rest.
        if (v && !v.banked && cost > 0 && value >= cost * t.bankAt) {
          const part = (h.token_amount * BigInt(Math.round(t.bankShare * 1000))) / 1000n;
          if (part > 0n && part < h.token_amount) {
            orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 9000 });
            free -= txFee;
            v.banked = true;
          }
        }
      }

      // ---- Pyramid opens and adds, strongest proven demand first.
      // Score blends breadth of buyers with reserve depth; mint string
      // breaks ties so the order is total and replay-stable.
      interface Cand { mint: string; v: Tape; held: boolean; score: number }
      const cands: Cand[] = [];
      const consider = (mint: string, v: Tape): void => {
        if (v.complete || v.isProbe || v.leaving) return;
        const held = state.positions.has(mint);
        if (!held) {
          if (lateWindow || riskScale === 0) return;
          if (pyramidsHeld + cands.filter((c) => !c.held).length >= t.maxPyramids) return;
          if (!v.sawCreate || v.creatorDumped) return;
          if (v.lastRq < t.openMinRq || v.lastRq > t.openMaxRq) return;
          if (v.buyers.size < t.minBuyers) return;
          const total = v.buySol + v.sellSol;
          if (total > 0 && v.sellSol / total > t.maxSellShare) return;
          if (v.peakRq > 0 && v.lastRq < v.peakRq * t.peakFrac) return;
          if (v.shockSlot >= 0 && slot - v.shockSlot <= 2) return;
        } else {
          // Adds only into strength: reserve near peak, below harvest.
          if (v.lastRq >= t.harvestRq) return;
          if (v.peakRq > 0 && v.lastRq < v.peakRq * 0.98) return;
          if (v.shockSlot >= 0 && slot - v.shockSlot <= 2) return;
        }
        cands.push({ mint, v, held, score: v.buyers.size * Math.min(v.lastRq, 60) });
      };
      for (const mint of touched) consider(mint, tape.get(mint)!);
      for (const mint of state.positions.keys()) {
        if (seenNow.has(mint)) continue;
        const v = tape.get(mint);
        if (v) consider(mint, v);
      }
      cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

      const positionCap = state.hello.caps.max_open_positions;
      for (const { mint, v, held } of cands) {
        if (orders.length >= orderCap) break;
        if (sellPending.has(mint)) continue;
        if (!held && state.committedPositionCount() +
            orders.filter((o) => o.side === 'buy').length >= positionCap) continue;
        const cap = state.maxBuyLamports(mint);
        if (cap <= 0n) continue;
        const cost = held ? Number(state.positions.get(mint)!.cost_lamports) / LAMPORTS : 0;
        // Probation: a fresh pyramid stays small until reserve depth
        // confirms; after that it may grow to the equity/reserve target.
        const target = v.lastRq < 20
          ? 0.08
          : Math.min(equity * t.equityFrac * (held ? 1 : riskScale), v.lastRq * t.reserveFrac);
        const room = target - cost - (buyPendingSol.get(mint) ?? 0);
        if (room <= 0.005) continue;
        let amount = BigInt(Math.floor(Math.min(room, (Number(cap) / LAMPORTS) * 0.97) * LAMPORTS));
        if (amount > free - txFee) amount = free - txFee;
        if (amount < MIN_BUY) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: 3000 });
        free -= amount + txFee;
        if (!held) pyramidsHeld++;
      }

      // ---- Probe tier: breadth guardrail, one cheap round trip at a
      // time on a liquid coin that has not traded yet. 28 coins x
      // 0.012 SOL = 0.336 SOL of flow, reused as each probe exits; the
      // expected fee bleed is a few ten-thousandths of a SOL per probe.
      if (tradedCoins.size < t.probeCoins && orders.length < orderCap && !finalWindow) {
        const committed = state.committedPositionCount() +
          orders.filter((o) => o.side === 'buy').length;
        if (committed < positionCap) {
          let best: { mint: string; v: Tape } | null = null;
          for (const mint of touched) {
            const v = tape.get(mint)!;
            if (v.complete || v.leaving || v.isProbe) continue;
            if (tradedCoins.has(mint) || state.positions.has(mint) || buyPending.has(mint)) continue;
            if (orders.some((o) => o.side === 'buy' && o.mint === mint)) continue;
            if (v.lastRq < 3 || v.buyers.size < 4 || v.creatorDumped) continue;
            if (v.peakRq > 0 && v.lastRq < v.peakRq * 0.95) continue;
            const amount = BigInt(Math.floor(t.probeSol * LAMPORTS));
            if (state.maxBuyLamports(mint) < amount || free < amount + txFee) continue;
            if (best === null || v.lastRq > best.v.lastRq) best = { mint, v };
          }
          if (best !== null) {
            best.v.isProbe = true;
            const amount = BigInt(Math.floor(t.probeSol * LAMPORTS));
            orders.push({ side: 'buy', mint: best.mint, quote_lamports: amount, max_slippage_bps: 3000 });
            free -= amount + txFee;
          }
        }
      }

      return orders.slice(0, orderCap);
    },
  };
}
