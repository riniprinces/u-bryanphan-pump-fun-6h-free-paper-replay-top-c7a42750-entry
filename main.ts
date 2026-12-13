// Proven-Flow Momentum — pump.fun 6h paper replay bot.
//
// Idea: most bonding-curve coins die, but a coin that attracts broad,
// persistent buy flow early (many unique buyers, buy volume dominating,
// reserve already building, price up modestly from launch but nowhere
// near extended) often pops once more before it fades. This bot buys
// only that proven flow, early enough that a modest pop dwarfs fees,
// refuses to chase spikes (tight buy slippage), banks the whole
// position into the first real pop instead of round-tripping it,
// and cuts losers mechanically. Position size is deliberately modest:
// the edge per trade is thin and fees tax every round trip, so capital
// preservation beats swinging for a multiple. A pace guard loosens
// thresholds in steps if completed round trips fall behind the rate
// the 20-distinct-mint guardrail needs, because failing the bar ranks
// below every entry that meets it.
//
// Deterministic: no clock, no environment, no Math.random. State is
// reconciled from fills so a mint can never be double-bought or lost.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const FLOW = 750; // medium flow window (slots)
const SHORT = 200; // short flow window: freshness + exit flips

const CFG = {
  minReserve: 1.5, maxReserve: 20, // early: cap still allows >= 0.015 SOL
  minBuyShare: 0.83, minNet: 0.9, minBuyVol: 1.15,
  minBuyers: 9, minWindowTrades: 13, minTotalTrades: 18,
  minAge: 50, maxWhale: 0.42,
  minMomentum: 0.02, maxMomentum: 0.55,
  minExtension: 1.05, maxExtension: 2.1, maxPullback: 0.08,
  minScore: 2.6,
  baseBuy: 0.06, maxBuy: 0.15, maxCoinCost: 0.5,
  pyramidGains: [9, 9], pyramidSol: 0, // quick-pop exit: no pyramiding
  stopLoss: -0.09, tpGain: 0.2, tpFraction: 1,
  trailArm: 0.3, trailGiveback: 0.1,
  timeStop: 2500, timeStopGain: 0.02, stale: 1500,
  buySlipBps: 500, sellSlipBps: 4000, cashBuffer: 1,
  maxEntriesPerMint: 2,
  coolWin: 2000, coolLoss: 6000, coolReject: 200, coolSlip: 60,
};

interface Trade { slot: number; sol: number; user: string }
interface Mint {
  firstSeen: number; created: number | null; creator: string | null;
  firstPrice: number; lastPrice: number; peakPrice: number;
  lastTrade: number; creatorSell: number; trades: number;
  recent: Trade[]; prices: { slot: number; price: number }[];
  cooldownUntil: number; entries: number;
}
interface Meta {
  entrySlot: number; peakPrice: number; partialTaken: boolean;
  partialOrdered: boolean; pyramids: number; exitGain: number;
}

const mints = new Map<string, Mint>();
const metas = new Map<string, Meta>();
const roundTrips = new Set<string>();
let firstSlot = -1;

const priceOf = (q: bigint, t: bigint): number => (t === 0n ? 0 : Number(q) / Number(t));

function mintFor(mint: string, slot: number, price: number): Mint {
  let s = mints.get(mint);
  if (!s) {
    s = {
      firstSeen: slot, created: null, creator: null, firstPrice: price,
      lastPrice: price, peakPrice: price, lastTrade: slot, creatorSell: -1,
      trades: 0, recent: [], prices: [], cooldownUntil: 0, entries: 0,
    };
    mints.set(mint, s);
  }
  return s;
}

function prune(s: Mint, slot: number): void {
  const cut = slot - FLOW - 50;
  while (s.recent.length && s.recent[0].slot < cut) s.recent.shift();
  while (s.prices.length > 1 && s.prices[0].slot < cut) s.prices.shift();
  if (s.recent.length > 800) s.recent.splice(0, s.recent.length - 800);
  if (s.prices.length > 800) s.prices.splice(0, s.prices.length - 800);
}

interface Flow { buy: number; sell: number; net: number; share: number; buyers: number; trades: number; whale: number }
function flowOf(s: Mint, slot: number, window: number): Flow {
  let buy = 0, sell = 0, trades = 0, largest = 0;
  const buyers = new Set<string>();
  for (const t of s.recent) {
    if (t.slot < slot - window) continue;
    trades++;
    if (t.sol >= 0) { buy += t.sol; largest = Math.max(largest, t.sol); buyers.add(t.user); }
    else sell -= t.sol;
  }
  const total = buy + sell;
  return { buy, sell, net: buy - sell, share: total > 0 ? buy / total : 0, buyers: buyers.size, trades, whale: buy > 0 ? largest / buy : 0 };
}

function momentumOf(s: Mint, slot: number): number {
  let ref = s.prices.length ? s.prices[0].price : s.lastPrice;
  for (const p of s.prices) {
    if (p.slot <= slot - FLOW) ref = p.price; else break;
  }
  return ref > 0 ? s.lastPrice / ref - 1 : 0;
}

// Guardrail pacing: >= 20 distinct-mint round trips in 6h or rank last.
// Loosen early enough that a quiet final window still clears the bar.
function loosenLevel(slot: number): number {
  if (firstSlot < 0) return 0;
  const elapsed = slot - firstSlot;
  const distinct = roundTrips.size + metas.size;
  if (elapsed > 28000 && distinct < 14) return 2;
  if (elapsed > 9000 && distinct < (elapsed / 2200) * 0.65) return 1;
  return 0;
}

function entryScore(s: Mint, slot: number, reserve: number, loosen: number): number | null {
  if (slot < s.cooldownUntil || s.entries >= CFG.maxEntriesPerMint) return null;
  if (s.trades < CFG.minTotalTrades) return null;
  if (s.created !== null && slot - s.created < CFG.minAge) return null;
  if (s.creatorSell >= 0 && slot - s.creatorSell < FLOW) return null; // creator dumping
  const minReserve = loosen === 2 ? 0.8 : loosen === 1 ? 1.1 : CFG.minReserve;
  if (reserve < minReserve || reserve > CFG.maxReserve) return null;

  const flow = flowOf(s, slot, FLOW);
  const short = flowOf(s, slot, SHORT);
  if (flow.share < (loosen === 2 ? 0.66 : loosen === 1 ? 0.75 : CFG.minBuyShare)) return null;
  if (flow.net < (loosen === 2 ? 0.22 : loosen === 1 ? 0.5 : CFG.minNet)) return null;
  if (flow.buy < (loosen === 2 ? 0.38 : loosen === 1 ? 0.68 : CFG.minBuyVol)) return null;
  if (flow.buyers < (loosen === 2 ? 5 : loosen === 1 ? 7 : CFG.minBuyers)) return null;
  if (flow.trades < (loosen === 2 ? 8 : CFG.minWindowTrades)) return null;
  if (flow.whale > CFG.maxWhale && flow.buyers < 14) return null;
  if (short.net < 0.12 || short.share < 0.68) return null; // flow still coming in now

  const momentum = momentumOf(s, slot);
  if (momentum < CFG.minMomentum || momentum > CFG.maxMomentum) return null;
  if (s.peakPrice > 0 && s.lastPrice < s.peakPrice * (1 - CFG.maxPullback)) return null;

  const extension = s.firstPrice > 0 ? s.lastPrice / s.firstPrice : 1;
  const sawLaunch = s.created !== null && s.firstSeen - s.created < 2000;
  if (sawLaunch && (extension < CFG.minExtension || extension > CFG.maxExtension)) return null;

  let score = 0;
  score += Math.min(flow.net, 3) * 1.2;
  score += (flow.share - 0.5) * 6;
  score += Math.min(flow.buyers, 20) * 0.12;
  score += Math.min(momentum, 0.6) * 2.5;
  score += Math.min(reserve, 30) * 0.03;
  score += Math.min(flow.net / Math.max(reserve, 1), 0.5) * 2;
  if (sawLaunch && extension > 1.7) score -= (extension - 1.7) * 0.5;
  if (flow.whale > 0.3) score -= (flow.whale - 0.3) * 2;
  if (score < (loosen === 2 ? 1.1 : loosen === 1 ? 1.9 : CFG.minScore)) return null;
  return score;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: OrderInput[] = [];
    const touched = new Set<string>();
    const maxOrders = state.hello.caps.max_orders_per_batch;

    for (const fill of batch.fills) {
      const s = mints.get(fill.mint);
      const meta = metas.get(fill.mint);
      if (fill.status !== 'filled') {
        if (fill.side === 'buy') {
          if (!state.positions.has(fill.mint)) metas.delete(fill.mint);
          else if (meta && meta.pyramids > 0) meta.pyramids--;
        } else if (meta) meta.partialOrdered = false;
        if (s) s.cooldownUntil = Math.max(s.cooldownUntil, slot + (fill.reason === 'max_slippage' ? CFG.coolSlip : CFG.coolReject));
        continue;
      }
      if (fill.side === 'buy') {
        if (!meta) metas.set(fill.mint, { entrySlot: slot, peakPrice: s?.lastPrice ?? 0, partialTaken: false, partialOrdered: false, pyramids: 0, exitGain: 0 });
      } else if (!state.positions.has(fill.mint)) {
        roundTrips.add(fill.mint);
        if (s && meta) s.cooldownUntil = Math.max(s.cooldownUntil, slot + (meta.exitGain > 0.1 ? CFG.coolWin : CFG.coolLoss));
        metas.delete(fill.mint);
      } else if (meta && meta.partialOrdered) {
        meta.partialTaken = true;
        meta.partialOrdered = false;
      }
    }

    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        const s = mintFor(e.mint, e.slot, price);
        s.created = e.slot; s.creator = e.creator;
        s.firstPrice = price; s.lastPrice = price;
        s.peakPrice = Math.max(s.peakPrice, price);
        s.prices.push({ slot: e.slot, price });
      } else if (e.event === 'TradeEvent') {
        const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        const s = mintFor(e.mint, e.slot, price);
        if (s.firstPrice === 0) s.firstPrice = price;
        s.lastPrice = price;
        s.peakPrice = Math.max(s.peakPrice, price);
        s.lastTrade = e.slot;
        s.trades++;
        if (!e.is_buy && s.creator !== null && e.user === s.creator) s.creatorSell = e.slot;
        const sol = Number(BigInt(e.quote_amount)) / LAMPORTS;
        s.recent.push({ slot: e.slot, sol: e.is_buy ? sol : -sol, user: e.user });
        s.prices.push({ slot: e.slot, price });
        prune(s, slot);
        touched.add(e.mint);
      } else {
        const s = mints.get(e.mint);
        if (s) s.cooldownUntil = Number.MAX_SAFE_INTEGER; // completed: never enter
      }
    }

    const pending = new Set<string>();
    for (const p of state.pending.values()) pending.add(p.order.mint);
    let freeCash = Number(state.freeCashLamports()) / LAMPORTS;

    // Exits and pyramids.
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pending.has(mint)) continue;
      const curve = state.curves.get(mint);
      const s = mints.get(mint);
      if (!curve || curve.complete) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      let meta = metas.get(mint);
      if (!meta) {
        meta = { entrySlot: slot, peakPrice: price, partialTaken: false, partialOrdered: false, pyramids: 0, exitGain: 0 };
        metas.set(mint, meta);
      }
      meta.peakPrice = Math.max(meta.peakPrice, price);
      const tokens = Number(holding.token_amount);
      const cost = Number(holding.cost_lamports) / LAMPORTS;
      const gain = cost > 0 ? (tokens * price) / LAMPORTS / cost - 1 : 0;
      const peakGain = cost > 0 ? (tokens * meta.peakPrice) / LAMPORTS / cost - 1 : gain;
      const held = slot - meta.entrySlot;
      const short = s ? flowOf(s, slot, SHORT) : null;
      const flow = s ? flowOf(s, slot, FLOW) : null;

      let sellFraction = 0;
      if (gain <= CFG.stopLoss) sellFraction = 1;
      else if (peakGain >= CFG.trailArm && price <= meta.peakPrice * (1 - CFG.trailGiveback)) sellFraction = 1;
      else if (short && short.sell > 0.3 && short.share < 0.35 && gain < 0.25) sellFraction = 1;
      else if (flow && flow.sell > flow.buy * 1.5 && flow.sell > 0.5 && gain < 0.2) sellFraction = 1;
      else if (s && slot - s.lastTrade > CFG.stale && held > CFG.stale) sellFraction = 1;
      else if (held > CFG.timeStop && gain < CFG.timeStopGain) sellFraction = 1;
      else if (!meta.partialTaken && gain >= CFG.tpGain) sellFraction = CFG.tpFraction;

      if (sellFraction > 0) {
        const sellTokens = sellFraction >= 1 ? holding.token_amount : (holding.token_amount * BigInt(Math.round(sellFraction * 100))) / 100n;
        if (sellTokens > 0n) {
          orders.push({ side: 'sell', mint, token_amount: sellTokens, max_slippage_bps: CFG.sellSlipBps });
          pending.add(mint);
          if (sellFraction >= 1) meta.exitGain = gain; else meta.partialOrdered = true;
          continue;
        }
      }

      const nextPyramid = CFG.pyramidGains[meta.pyramids];
      if (nextPyramid !== undefined && gain >= nextPyramid && flow && flow.share >= 0.65 && flow.net > 0.3
        && cost < CFG.maxCoinCost && freeCash > CFG.cashBuffer + CFG.pyramidSol) {
        const cap = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        const add = Math.min(CFG.pyramidSol, cap * 0.98, CFG.maxCoinCost - cost);
        if (add >= 0.03) {
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(add * LAMPORTS)), max_slippage_bps: CFG.buySlipBps });
          pending.add(mint);
          meta.pyramids++;
          freeCash -= add;
        }
      }
    }

    // Fresh entries: only coins touched this batch have fresh flow.
    const slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (slotsFree > 0 && orders.length < maxOrders && freeCash > CFG.cashBuffer + CFG.baseBuy) {
      const loosen = loosenLevel(slot);
      const candidates: { mint: string; score: number; cap: number }[] = [];
      for (const mint of touched) {
        if (state.positions.has(mint) || pending.has(mint) || metas.has(mint)) continue;
        const s = mints.get(mint);
        const curve = state.curves.get(mint);
        if (!s || !curve || curve.complete) continue;
        const score = entryScore(s, slot, Number(curve.real_quote_reserves) / LAMPORTS, loosen);
        if (score === null) continue;
        const cap = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        if (cap < 0.02) continue;
        candidates.push({ mint, score, cap });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      let opened = 0;
      for (const c of candidates) {
        if (opened >= Math.min(slotsFree, 2) || orders.length >= maxOrders) break;
        const strength = Math.min(Math.max((c.score - 1.5) / 5, 0), 1);
        const size = Math.min(CFG.baseBuy + strength * (CFG.maxBuy - CFG.baseBuy), c.cap * 0.98);
        if (size < 0.02 || freeCash - size < CFG.cashBuffer) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: BigInt(Math.floor(size * LAMPORTS)), max_slippage_bps: CFG.buySlipBps });
        pending.add(c.mint);
        freeCash -= size;
        const s = mints.get(c.mint);
        if (s) s.entries++;
        metas.set(c.mint, { entrySlot: slot, peakPrice: s?.lastPrice ?? 0, partialTaken: false, partialOrdered: false, pyramids: 0, exitGain: 0 });
        opened++;
      }
    }

    if (mints.size > 2500 && batch.seq % 2000 === 0) {
      for (const [mint, s] of mints) {
        if (!state.positions.has(mint) && slot - s.lastTrade > 30000) mints.delete(mint);
      }
    }
    return orders.slice(0, maxOrders);
  },
});
