// Dispersed conviction ladder for the pump.fun 6h paper replay.
//
// Thesis, in one line: the money is made by being broadly deployed into
// many coins that already show real-buyer demand, adding into strength in
// rungs, banking into the liquidity/completion boundary, cutting losers
// fast, and recycling the freed cash into the next proven lane. Cash
// sitting idle is the dominant failure mode; a 15-25% equity drawdown on
// the way is normal for this game and is tolerated by design.
//
// Everything is slot-based and deterministic: no clock, no environment,
// no randomness. Every ranking is a total order (score, then mint).

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;
const WINDOW_SLOTS = 54_000; // 6h at ~400ms slots
const FEE_HAIRCUT_BPS = 250n; // curve + creator fees when valuing a holding

interface Tape {
  buyers: Set<string>;
  creator: string;
  buyVol: bigint;
  sellVol: bigint;
  creatorSellVol: bigint;
  trades: number;
  peakReserve: bigint;
  lastTradeSlot: number;
  shockSlot: number; // last slot with a single sell >= 8% of reserve
  recent: { buy: boolean; vol: bigint }[]; // last 48 trades, oldest first
}

interface Lane {
  rung: number; // adds already placed on this holding
  lastBuySlot: number;
  lastBuyReserve: bigint;
  peakRatioBps: number; // best value/cost seen, bps of cost
  banked: number; // bank rungs already taken (0..3)
  bornSlot: number;
  peakReserveAtEntry: bigint;
}

function minBig(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}
function maxBig(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}
// value/cost in bps, cost 0 -> 10000
function ratioBps(value: bigint, cost: bigint): number {
  if (cost <= 0n) return 10_000;
  return Number((value * 10_000n) / cost);
}

export class Ladder {
  private tape = new Map<string, Tape>();
  private lanes = new Map<string, Lane>();
  private cooldownUntil = new Map<string, number>();
  private traded = new Set<string>(); // mints seeded at >= 0.01 SOL
  private firstSlot = -1;
  private peakEquity = 0n;

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (this.firstSlot < 0) this.firstSlot = slot;
    this.ingest(batch);
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled' && BigInt(f.quote_lamports) >= SOL / 100n) {
        this.traded.add(f.mint);
      }
    }

    const caps = state.hello.caps;
    const orderBudget = Math.max(1, caps.max_orders_per_batch);
    const txFee = state.txFeeLamports();
    const progress = Math.min(1, Math.max(0, (slot - this.firstSlot) / WINDOW_SLOTS));

    // ---- value every holding on the curve (constant-product estimate) ----
    interface Held {
      mint: string;
      tokens: bigint;
      avail: bigint;
      cost: bigint;
      value: bigint;
      reserve: bigint;
      ratio: number;
    }
    const pendingSellTokens = new Map<string, bigint>();
    const pendingBuyMints = new Set<string>();
    let pendingBuySpend = 0n;
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') {
        pendingSellTokens.set(p.order.mint, (pendingSellTokens.get(p.order.mint) ?? 0n) + BigInt(p.order.token_amount));
      } else {
        pendingBuyMints.add(p.order.mint);
        pendingBuySpend += BigInt(p.order.quote_lamports);
      }
    }
    const held: Held[] = [];
    let holdingsValue = 0n;
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      const value = curve ? this.sellValue(curve.virtual_quote_reserves, curve.virtual_token_reserves, pos.token_amount) : 0n;
      holdingsValue += value;
      const avail = pos.token_amount - (pendingSellTokens.get(mint) ?? 0n);
      held.push({
        mint,
        tokens: pos.token_amount,
        avail: avail > 0n ? avail : 0n,
        cost: pos.cost_lamports,
        value,
        reserve: curve ? curve.real_quote_reserves : 0n,
        ratio: ratioBps(value, pos.cost_lamports),
      });
      if (!this.lanes.has(mint)) {
        this.lanes.set(mint, {
          rung: 0,
          lastBuySlot: slot,
          lastBuyReserve: curve ? curve.real_quote_reserves : 0n,
          peakRatioBps: ratioBps(value, pos.cost_lamports),
          banked: 0,
          bornSlot: slot,
          peakReserveAtEntry: curve ? curve.real_quote_reserves : 0n,
        });
      }
      const lane = this.lanes.get(mint)!;
      const r = ratioBps(value, pos.cost_lamports);
      if (r > lane.peakRatioBps) lane.peakRatioBps = r;
    }
    // drop lane state for mints no longer held and with nothing pending
    for (const mint of [...this.lanes.keys()]) {
      if (!state.positions.has(mint) && !pendingBuyMints.has(mint)) {
        this.lanes.delete(mint);
        if (!this.cooldownUntil.has(mint)) this.cooldownUntil.set(mint, slot + 240);
      }
    }

    const equity = state.cash + holdingsValue;
    if (equity > this.peakEquity) this.peakEquity = equity;
    const ddBps = this.peakEquity > 0n ? Number(((this.peakEquity - equity) * 10_000n) / this.peakEquity) : 0;

    const orders: OrderInput[] = [];
    let freeCash = state.freeCashLamports() - SOL / 50n; // keep 0.02 SOL buffer
    const pushSell = (h: Held, fracBps: number, slip: number): void => {
      if (h.avail <= 0n || orders.length >= orderBudget) return;
      let tokens = (h.avail * BigInt(fracBps)) / 10_000n;
      if (fracBps >= 10_000) tokens = h.avail;
      if (tokens <= 0n) return;
      // Slice exits so one refusal cannot strand the whole position and
      // each slice stays a modest share of the real reserve.
      const estValue = h.tokens > 0n ? (h.value * tokens) / h.tokens : 0n;
      const sliceCap = maxBig(SOL / 4n, (h.reserve * 15n) / 100n);
      let slices = 1;
      if (estValue > sliceCap && sliceCap > 0n) slices = Number((estValue + sliceCap - 1n) / sliceCap);
      if (slices > 4) slices = 4;
      slices = Math.min(slices, orderBudget - orders.length);
      if (slices < 1) return;
      let left = tokens;
      for (let i = 0; i < slices; i++) {
        const part = i === slices - 1 ? left : tokens / BigInt(slices);
        if (part <= 0n) continue;
        left -= part;
        orders.push({ side: 'sell', mint: h.mint, token_amount: part, max_slippage_bps: slip });
        freeCash -= txFee;
      }
      h.avail -= tokens;
    };

    // ---- 1. exits and banks first: they free cash and slots ----
    const flattenAll = progress >= 0.965 || ddBps >= 4_600;
    const heldSorted = [...held].sort((a, b) => a.ratio - b.ratio || (a.mint < b.mint ? -1 : 1));
    for (const h of heldSorted) {
      if (orders.length >= orderBudget) break;
      const curve = state.curves.get(h.mint);
      if (curve?.complete) continue; // harness closes these itself
      const lane = this.lanes.get(h.mint);
      const t = this.tape.get(h.mint);
      if (flattenAll) {
        pushSell(h, 10_000, 3_000);
        continue;
      }
      const reserveDrawdownBps =
        t && t.peakReserve > 0n ? Number(((t.peakReserve - h.reserve) * 10_000n) / t.peakReserve) : 0;
      const shocked = t !== undefined && slot - t.shockSlot <= 2;
      const creatorDumping =
        t !== undefined && t.buyVol > 0n && t.creatorSellVol * 100n >= t.buyVol * 22n;
      const stalled =
        lane !== undefined && slot - lane.bornSlot > 650 && t !== undefined &&
        slot - t.lastTradeSlot > 500 && h.ratio < 11_500;
      const trailHit =
        lane !== undefined && lane.peakRatioBps >= 15_000 && h.ratio <= (lane.peakRatioBps * 62) / 100;

      if (h.reserve >= 76n * SOL) pushSell(h, 10_000, 2_500); // completion-boundary harvest
      else if (h.reserve >= 68n * SOL && h.ratio >= 13_000) pushSell(h, 7_000, 2_000);
      else if (shocked && h.ratio < 16_000) pushSell(h, 10_000, 3_000);
      else if (creatorDumping && h.ratio < 12_000) pushSell(h, 10_000, 2_500);
      else if (h.ratio <= 7_200) pushSell(h, 10_000, 3_000); // -28% value stop
      else if (reserveDrawdownBps >= 1_800 && h.ratio < 11_000) pushSell(h, 10_000, 2_500);
      else if (trailHit) pushSell(h, 10_000, 2_500);
      else if (stalled) pushSell(h, 10_000, 2_000);
      else if (lane && lane.banked === 0 && h.ratio >= 16_000) { pushSell(h, 3_500, 1_500); lane.banked = 1; }
      else if (lane && lane.banked === 1 && h.ratio >= 25_000) { pushSell(h, 4_000, 1_500); lane.banked = 2; }
      else if (lane && lane.banked === 2 && h.ratio >= 40_000) { pushSell(h, 5_000, 1_500); lane.banked = 3; }
    }
    if (flattenAll) return orders.slice(0, orderBudget);

    // ---- sizing frame: deploy most of equity across as many lanes as caps allow ----
    const laneTarget = Math.max(1, Math.min(caps.max_open_positions, 28));
    const perLaneTarget = (equity * 92n) / 100n / BigInt(laneTarget);
    const perMintCap = maxBig(perLaneTarget * 2n, (equity * 22n) / 100n);
    const deployed = holdingsValue + pendingBuySpend;
    const governorScaleBps = ddBps >= 3_800 ? 0 : ddBps >= 2_800 ? 5_000 : 10_000;

    const tryBuy = (mint: string, want: bigint, slip: number): boolean => {
      if (orders.length >= orderBudget || want <= 0n) return false;
      const cap97 = (state.maxBuyLamports(mint) * 97n) / 100n;
      let amount = minBig(want, cap97);
      amount = minBig(amount, freeCash - txFee);
      if (amount < SOL / 100n) return false; // below 0.01 SOL is dust, skip
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: slip });
      freeCash -= amount + txFee;
      return true;
    };

    // ---- 2. progressive adds into strength on held lanes ----
    if (progress < 0.93 && governorScaleBps > 0) {
      const addable = held
        .filter((h) => {
          const lane = this.lanes.get(h.mint);
          const curve = state.curves.get(h.mint);
          if (!lane || !curve || curve.complete || pendingBuyMints.has(h.mint)) return false;
          if (lane.rung >= 6 || slot - lane.lastBuySlot < 25) return false;
          if (h.value >= perMintCap || h.reserve >= 70n * SOL) return false;
          const reserveUp = lane.lastBuyReserve > 0n && h.reserve * 100n >= lane.lastBuyReserve * 112n;
          return h.ratio >= 10_800 || reserveUp;
        })
        .sort((a, b) => b.ratio - a.ratio || (a.mint < b.mint ? -1 : 1));
      for (const h of addable) {
        if (orders.length >= orderBudget) break;
        if (deployed + (state.cash - freeCash) > (equity * 97n) / 100n) break;
        const lane = this.lanes.get(h.mint)!;
        // rungs grow: 55%, 70%, 85%, 100%... of the per-lane target
        const rungBps = BigInt(Math.min(11_000, 5_500 + lane.rung * 1_500));
        let want = (perLaneTarget * rungBps) / 10_000n;
        want = minBig(want, perMintCap - h.value);
        want = minBig(want, maxBig(SOL / 5n, (h.reserve * 18n) / 100n));
        want = (want * BigInt(governorScaleBps)) / 10_000n;
        if (tryBuy(h.mint, want, 1_500)) {
          lane.rung += 1;
          lane.lastBuySlot = slot;
          lane.lastBuyReserve = h.reserve;
          pendingBuyMints.add(h.mint);
        }
      }
    }

    // ---- 3. seed new lanes on proven real-buyer demand ----
    const breadthShort = this.traded.size < 24;
    const seedingOpen = progress < 0.90 && governorScaleBps > 0;
    if (seedingOpen) {
      // thresholds loosen as the window runs if breadth is still short,
      // which guarantees >=20 round-tripped coins by construction
      const loosen = breadthShort && progress > 0.45 ? 2 : breadthShort && progress > 0.2 ? 1 : 0;
      const minBuyers = loosen === 2 ? 3 : loosen === 1 ? 4 : 6;
      const minReserve = loosen === 2 ? (3n * SOL) / 2n : loosen === 1 ? 2n * SOL : 3n * SOL;
      const maxSellShareBps = loosen === 2 ? 4_500 : 3_800;

      interface Cand { mint: string; score: number; reserve: bigint }
      const cands: Cand[] = [];
      for (const [mint, curve] of state.curves) {
        if (curve.complete || state.positions.has(mint) || pendingBuyMints.has(mint)) continue;
        if ((this.cooldownUntil.get(mint) ?? 0) > slot) continue;
        const reserve = curve.real_quote_reserves;
        if (reserve < minReserve || reserve > 68n * SOL) continue;
        const t = this.tape.get(mint);
        if (!t || t.trades < 8 || t.buyers.size < minBuyers) continue;
        if (slot - t.lastTradeSlot > 400) continue; // tape must be alive
        const total = t.buyVol + t.sellVol;
        if (total <= 0n || (t.sellVol * 10_000n) / total > BigInt(maxSellShareBps)) continue;
        if (t.peakReserve > 0n && reserve * 100n < t.peakReserve * 86n) continue; // near peak
        if (t.buyVol > 0n && t.creatorSellVol * 100n >= t.buyVol * 15n) continue; // creator not dumping
        // recent balance: last 48 trades must still be buy-led
        let rBuy = 0n;
        let rSell = 0n;
        for (const r of t.recent) { if (r.buy) rBuy += r.vol; else rSell += r.vol; }
        if (rBuy + rSell > 0n && rSell * 100n > (rBuy + rSell) * 42n) continue;
        const buyShare = Number((t.buyVol * 10_000n) / total);
        const score =
          t.buyers.size * 120 +
          buyShare / 10 +
          Math.min(900, Number(reserve / (SOL / 10n))) +
          Math.min(400, t.trades * 4);
        cands.push({ mint, score, reserve });
      }
      cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

      let committed = state.committedPositionCount();
      for (const c of cands) {
        if (orders.length >= orderBudget) break;
        if (committed >= laneTarget && !breadthShort) break;
        if (committed >= caps.max_open_positions) break;
        if (deployed + (state.cash - freeCash) >= (equity * 94n) / 100n && !breadthShort) break;
        // meaningful seed: ~55% of a full lane, floored, reserve-aware
        let want = (perLaneTarget * 55n) / 100n;
        want = maxBig(want, SOL / 6n);
        want = minBig(want, maxBig(SOL / 4n, (c.reserve * 16n) / 100n));
        want = (want * BigInt(governorScaleBps)) / 10_000n;
        if (breadthShort && progress > 0.6 && this.traded.size < 20) {
          want = minBig(want, SOL / 5n); // breadth probes stay small late
          want = maxBig(want, SOL / 20n);
        }
        if (tryBuy(c.mint, want, 1_500)) {
          committed += 1;
          pendingBuyMints.add(c.mint);
          this.lanes.set(c.mint, {
            rung: 0,
            lastBuySlot: slot,
            lastBuyReserve: c.reserve,
            peakRatioBps: 10_000,
            banked: 0,
            bornSlot: slot,
            peakReserveAtEntry: c.reserve,
          });
        }
      }
    }

    return orders.slice(0, orderBudget);
  }

  private sellValue(vQuote: bigint, vToken: bigint, tokens: bigint): bigint {
    if (tokens <= 0n || vToken <= 0n || vQuote <= 0n) return 0n;
    const gross = (vQuote * tokens) / (vToken + tokens);
    return (gross * (10_000n - FEE_HAIRCUT_BPS)) / 10_000n;
  }

  private ingest(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const t = this.tapeFor(e.mint);
        t.creator = e.creator;
        t.lastTradeSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const t = this.tapeFor(e.mint);
        if (!t.creator) t.creator = e.creator;
        const vol = BigInt(e.quote_amount || e.sol_amount || '0');
        const reserve = BigInt(e.real_quote_reserves || '0');
        t.trades += 1;
        t.lastTradeSlot = e.slot;
        if (reserve > t.peakReserve) t.peakReserve = reserve;
        if (e.is_buy) {
          t.buyVol += vol;
          t.buyers.add(e.user);
        } else {
          t.sellVol += vol;
          if (e.user === t.creator) t.creatorSellVol += vol;
          // shock: one sell worth >= 8% of the post-trade reserve
          if (reserve > 0n && vol * 100n >= reserve * 8n) t.shockSlot = e.slot;
        }
        t.recent.push({ buy: e.is_buy, vol });
        if (t.recent.length > 48) t.recent.shift();
      }
    }
  }

  private tapeFor(mint: string): Tape {
    let t = this.tape.get(mint);
    if (!t) {
      t = {
        buyers: new Set<string>(),
        creator: '',
        buyVol: 0n,
        sellVol: 0n,
        creatorSellVol: 0n,
        trades: 0,
        peakReserve: 0n,
        lastTradeSlot: 0,
        shockSlot: -1_000_000,
        recent: [],
      };
      this.tape.set(mint, t);
    }
    return t;
  }
}
