// Proven-flow momentum bot for the pumpfun-replay/v2 harness.
//
// Most new bonding-curve coins die quietly; a minority attract broad,
// persistent buy flow and run toward completion. This bot refuses to guess
// which: it only buys after demand is proven on-chain — a real SOL reserve
// large enough to size into under the 1%-per-batch cap, many unique buyers
// (not one whale), buy volume clearly dominating sell volume in both a
// medium and a short window, no creator selling, price rising but neither
// parabolic nor already extended many multiples above launch. Winners get
// up to two pyramid adds while flow stays buy-dominant; exits are
// mechanical (stop, partial take-profit, trailing stop, short-window flow
// flip, time/staleness stops) so capital recycles into the next runner
// instead of rotting in dead positions.
//
// Selectivity is the edge: fees and slippage tax every round trip, so the
// bot trades rarely and only on the strongest flow, sizes up on those,
// refuses to chase a spiking price (tight buy slippage), and cuts losers
// fast. A pace guard watches completed round trips against the rate the
// 20-distinct-mint guardrail needs in a 6h window and loosens entry
// thresholds in steps if the bot falls behind, because failing the bar
// ranks below every entry that meets it.
//
// Deterministic: no clock, no environment, no Math.random. Every decision
// derives from hello/batch messages and this bot's own orders. Pending,
// rejected and failed orders are reconciled from fills so state can never
// double-buy a mint or lose track of a position.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// ------------------------------------------------------------------ tuning
// Slots are the only clock. The dev window runs ~4.7 slots/sec, so 750
// slots is roughly 3 minutes there; all windows scale with chain activity.
const CFG = {
  flowWindow: 750, // medium flow window for entries
  shortWindow: 200, // short flow window: entry freshness + exit flips
  momentumWindow: 750, // price-change lookback for entries

  minReserveSol: 6, // below this the 1% cap allows < 0.06 SOL buys
  maxReserveSol: 45, // completion is ~85; upside above this is capped
  minBuyShare: 0.72, // buy volume / total volume, medium window
  minNetFlowSol: 1.0,
  minBuyVolumeSol: 1.5,
  minUniqueBuyers: 8,
  minWindowTrades: 15,
  minTotalTrades: 30,
  minAgeSlots: 150, // skip the first sniper-bundle seconds
  maxWhaleShare: 0.5, // largest single buy / buy volume ceiling
  minMomentum: 0.05,
  maxMomentum: 0.8, // hotter than this in one window is a spike, not a trend
  minExtension: 1.2, // price vs launch price: must already be proven
  maxExtension: 3.5, // ...but not already many multiples up
  maxPullbackFromPeak: 0.1, // not already dumping from its high
  minScore: 3.2, // only the strongest candidates, never fill slots for free

  baseBuySol: 0.15,
  maxBuySol: 0.35, // scaled by signal strength, still cap-limited
  maxCoinCostSol: 0.8, // initial buy plus up to two pyramids
  pyramidGains: [0.2, 0.5], // unrealised gain earning each add
  pyramidSol: 0.2,

  stopLoss: -0.1,
  takeProfitGain: 0.25, // sell half here, trail the rest
  takeProfitFraction: 0.5,
  trailArmGain: 0.3, // trailing stop arms at this peak gain
  trailGiveback: 0.12, // exit this far below the peak price
  timeStopSlots: 3000, // recycle flat positions
  timeStopMinGain: 0.03,
  staleSlots: 1500, // no trades at all: dead coin, recover what's left

  buySlippageBps: 500, // don't chase a >5% two-slot spike
  sellSlippageBps: 4000, // exits must fill even into a dump
  cashBufferSol: 1,
  maxEntriesPerMint: 2,
  cooldownAfterWin: 2000,
  cooldownAfterLoss: 6000,
  cooldownAfterReject: 200,
  cooldownAfterSlippage: 60,
};

// ------------------------------------------------------------------- state
interface RecentTrade {
  slot: number;
  sol: number; // signed: + buy, - sell
  user: string;
}

interface PricePoint {
  slot: number;
  price: number;
}

interface MintStats {
  firstSeenSlot: number;
  createdSlot: number | null;
  creator: string | null;
  firstPrice: number;
  lastPrice: number;
  peakPrice: number;
  lastTradeSlot: number;
  lastCreatorSellSlot: number;
  trades: number;
  recent: RecentTrade[];
  prices: PricePoint[];
  cooldownUntil: number;
  entries: number;
}

interface PositionMeta {
  entrySlot: number;
  peakPrice: number;
  partialTaken: boolean;
  partialOrdered: boolean;
  pyramids: number;
  exitGain: number; // gain when a full exit was ordered (for cooldown)
}

const stats = new Map<string, MintStats>();
const metas = new Map<string, PositionMeta>();
const roundTripMints = new Set<string>();
let firstSlot = -1;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  return virtualToken === 0n ? 0 : Number(virtualQuote) / Number(virtualToken);
}

function statsFor(mint: string, slot: number, price: number): MintStats {
  let s = stats.get(mint);
  if (s === undefined) {
    s = {
      firstSeenSlot: slot,
      createdSlot: null,
      creator: null,
      firstPrice: price,
      lastPrice: price,
      peakPrice: price,
      lastTradeSlot: slot,
      lastCreatorSellSlot: -1,
      trades: 0,
      recent: [],
      prices: [],
      cooldownUntil: 0,
      entries: 0,
    };
    stats.set(mint, s);
  }
  return s;
}

function prune(s: MintStats, slot: number): void {
  const cutoff = slot - CFG.flowWindow - 50;
  while (s.recent.length > 0 && s.recent[0].slot < cutoff) s.recent.shift();
  while (s.prices.length > 1 && s.prices[0].slot < cutoff) s.prices.shift();
  if (s.recent.length > 800) s.recent.splice(0, s.recent.length - 800);
  if (s.prices.length > 800) s.prices.splice(0, s.prices.length - 800);
}

interface Flow {
  buySol: number;
  sellSol: number;
  netSol: number;
  buyShare: number;
  uniqueBuyers: number;
  trades: number;
  whaleShare: number;
}

function flowOf(s: MintStats, slot: number, window: number): Flow {
  let buySol = 0;
  let sellSol = 0;
  let trades = 0;
  let largestBuy = 0;
  const buyers = new Set<string>();
  for (const t of s.recent) {
    if (t.slot < slot - window) continue;
    trades++;
    if (t.sol >= 0) {
      buySol += t.sol;
      if (t.sol > largestBuy) largestBuy = t.sol;
      buyers.add(t.user);
    } else {
      sellSol -= t.sol;
    }
  }
  const total = buySol + sellSol;
  return {
    buySol,
    sellSol,
    netSol: buySol - sellSol,
    buyShare: total > 0 ? buySol / total : 0,
    uniqueBuyers: buyers.size,
    trades,
    whaleShare: buySol > 0 ? largestBuy / buySol : 0,
  };
}

function momentumOf(s: MintStats, slot: number): number {
  // Last price vs the price nearest momentumWindow slots ago. For a coin
  // younger than the window this is its move since first sight.
  let ref = s.prices.length > 0 ? s.prices[0].price : s.lastPrice;
  for (const p of s.prices) {
    if (p.slot <= slot - CFG.momentumWindow) ref = p.price;
    else break;
  }
  return ref > 0 ? s.lastPrice / ref - 1 : 0;
}

// ------------------------------------------------------- guardrail pacing
// Final window: 6h, >= 20 round trips on distinct mints or the entry ranks
// below every entry that meets the bar. Target one distinct mint per 2200
// slots (30+ over any plausible 6h slot count); loosen in steps if behind.
function loosenLevel(slot: number): number {
  if (firstSlot < 0) return 0;
  const elapsed = slot - firstSlot;
  const distinct = roundTripMints.size + metas.size;
  if (elapsed > 35000 && distinct < 13) return 2;
  if (elapsed > 12000 && distinct < (elapsed / 2200) * 0.65) return 1;
  return 0;
}

// ------------------------------------------------------------------ entry
function entryScore(
  s: MintStats,
  slot: number,
  realReserveSol: number,
  loosen: number,
): number | null {
  if (slot < s.cooldownUntil || s.entries >= CFG.maxEntriesPerMint) return null;
  if (s.trades < CFG.minTotalTrades) return null;
  if (s.createdSlot !== null && slot - s.createdSlot < CFG.minAgeSlots) return null;
  // Creator selling into the run is the classic rug tell: stand aside.
  if (s.lastCreatorSellSlot >= 0 && slot - s.lastCreatorSellSlot < CFG.flowWindow) return null;

  const minReserve = loosen === 2 ? 2.5 : loosen === 1 ? 4 : CFG.minReserveSol;
  if (realReserveSol < minReserve || realReserveSol > CFG.maxReserveSol) return null;

  const flow = flowOf(s, slot, CFG.flowWindow);
  const short = flowOf(s, slot, CFG.shortWindow);
  const minShare = loosen === 2 ? 0.58 : loosen === 1 ? 0.66 : CFG.minBuyShare;
  if (flow.buyShare < minShare) return null;
  if (flow.netSol < (loosen === 2 ? 0.2 : loosen === 1 ? 0.5 : CFG.minNetFlowSol)) return null;
  if (flow.buySol < (loosen === 2 ? 0.4 : loosen === 1 ? 0.8 : CFG.minBuyVolumeSol)) return null;
  if (flow.uniqueBuyers < (loosen === 2 ? 4 : loosen === 1 ? 6 : CFG.minUniqueBuyers)) return null;
  if (flow.trades < (loosen === 2 ? 6 : CFG.minWindowTrades)) return null;
  if (flow.whaleShare > CFG.maxWhaleShare && flow.uniqueBuyers < 12) return null;
  // Flow must still be coming in right now, not just earlier in the window.
  if (short.netSol < 0.15 || short.buyShare < 0.6) return null;

  const momentum = momentumOf(s, slot);
  if (momentum < CFG.minMomentum || momentum > CFG.maxMomentum) return null;
  if (s.peakPrice > 0 && s.lastPrice < s.peakPrice * (1 - CFG.maxPullbackFromPeak)) return null;

  let extension = 1;
  if (s.firstPrice > 0) extension = s.lastPrice / s.firstPrice;
  // Extension is only meaningful when we saw the coin near launch.
  const sawLaunch = s.createdSlot !== null && s.firstSeenSlot - s.createdSlot < 2000;
  if (sawLaunch && (extension < CFG.minExtension || extension > CFG.maxExtension)) return null;

  // Score: broad, persistent, accelerating net flow with room to run.
  let score = 0;
  score += Math.min(flow.netSol, 3) * 1.2;
  score += (flow.buyShare - 0.5) * 6;
  score += Math.min(flow.uniqueBuyers, 20) * 0.12;
  score += Math.min(momentum, 0.6) * 2.5;
  score += Math.min(realReserveSol, 30) * 0.03;
  score += Math.min(flow.netSol / Math.max(realReserveSol, 1), 0.5) * 2; // reserve growth rate
  if (momentum > 0.6) score -= (momentum - 0.6) * 1.5; // chasing penalty
  if (sawLaunch && extension > 2.5) score -= (extension - 2.5) * 0.4; // late-entry penalty
  if (flow.whaleShare > 0.4) score -= (flow.whaleShare - 0.4) * 2;
  if (score < (loosen === 2 ? 1.2 : loosen === 1 ? 2.2 : CFG.minScore)) return null;
  return score;
}

// -------------------------------------------------------------------- bot
await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: OrderInput[] = [];
    const touched = new Set<string>();
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // ---- reconcile fills before deciding anything ----
    for (const fill of batch.fills) {
      const s = stats.get(fill.mint);
      const meta = metas.get(fill.mint);
      if (fill.status !== 'filled') {
        // Rejected/failed: nothing traded. Undo tentative bookkeeping so a
        // later batch can retry cleanly, and cool the mint down briefly.
        if (fill.side === 'buy') {
          if (!state.positions.has(fill.mint)) metas.delete(fill.mint);
          else if (meta !== undefined && meta.pyramids > 0) meta.pyramids--;
        } else if (meta !== undefined) {
          meta.partialOrdered = false;
        }
        if (s !== undefined) {
          const cool = fill.reason === 'max_slippage' ? CFG.cooldownAfterSlippage : CFG.cooldownAfterReject;
          s.cooldownUntil = Math.max(s.cooldownUntil, slot + cool);
        }
        continue;
      }
      if (fill.side === 'buy') {
        if (meta === undefined) {
          metas.set(fill.mint, {
            entrySlot: slot,
            peakPrice: s?.lastPrice ?? 0,
            partialTaken: false,
            partialOrdered: false,
            pyramids: 0,
            exitGain: 0,
          });
        }
      } else if (!state.positions.has(fill.mint)) {
        // Position fully closed (our exit, completion, or flatten): the
        // round trip counts, and re-entry waits out a gain-based cooldown.
        roundTripMints.add(fill.mint);
        if (s !== undefined && meta !== undefined) {
          const cool = meta.exitGain > 0.1 ? CFG.cooldownAfterWin : CFG.cooldownAfterLoss;
          s.cooldownUntil = Math.max(s.cooldownUntil, slot + cool);
        }
        metas.delete(fill.mint);
      } else if (meta !== undefined && meta.partialOrdered) {
        meta.partialTaken = true;
        meta.partialOrdered = false;
      }
    }

    // ---- fold this batch's events into per-mint stats ----
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        const s = statsFor(e.mint, e.slot, price);
        s.createdSlot = e.slot;
        s.creator = e.creator;
        s.firstPrice = price;
        s.lastPrice = price;
        s.peakPrice = Math.max(s.peakPrice, price);
        s.prices.push({ slot: e.slot, price });
      } else if (e.event === 'TradeEvent') {
        const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        const s = statsFor(e.mint, e.slot, price);
        if (s.firstPrice === 0) s.firstPrice = price;
        s.lastPrice = price;
        s.peakPrice = Math.max(s.peakPrice, price);
        s.lastTradeSlot = e.slot;
        s.trades++;
        if (!e.is_buy && s.creator !== null && e.user === s.creator) {
          s.lastCreatorSellSlot = e.slot;
        }
        const sol = Number(BigInt(e.quote_amount)) / LAMPORTS;
        s.recent.push({ slot: e.slot, sol: e.is_buy ? sol : -sol, user: e.user });
        s.prices.push({ slot: e.slot, price });
        prune(s, slot);
        touched.add(e.mint);
      } else {
        // CompleteEvent: tradable life over, never enter again.
        const s = stats.get(e.mint);
        if (s !== undefined) s.cooldownUntil = Number.MAX_SAFE_INTEGER;
      }
    }

    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);
    let freeCashSol = Number(state.freeCashLamports()) / LAMPORTS;

    // ---- exits and pyramids on open positions ----
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      const s = stats.get(mint);
      if (curve === undefined || curve.complete) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;

      let meta = metas.get(mint);
      if (meta === undefined) {
        meta = {
          entrySlot: slot,
          peakPrice: price,
          partialTaken: false,
          partialOrdered: false,
          pyramids: 0,
          exitGain: 0,
        };
        metas.set(mint, meta);
      }
      meta.peakPrice = Math.max(meta.peakPrice, price);

      const tokens = Number(holding.token_amount);
      const costSol = Number(holding.cost_lamports) / LAMPORTS;
      const gain = costSol > 0 ? (tokens * price) / LAMPORTS / costSol - 1 : 0;
      const peakGain = costSol > 0 ? (tokens * meta.peakPrice) / LAMPORTS / costSol - 1 : gain;
      const heldSlots = slot - meta.entrySlot;
      const short = s !== undefined ? flowOf(s, slot, CFG.shortWindow) : null;
      const flow = s !== undefined ? flowOf(s, slot, CFG.flowWindow) : null;

      let sellFraction = 0;
      if (gain <= CFG.stopLoss) sellFraction = 1;
      else if (peakGain >= CFG.trailArmGain && price <= meta.peakPrice * (1 - CFG.trailGiveback)) sellFraction = 1;
      else if (short !== null && short.sellSol > 0.3 && short.buyShare < 0.35 && gain < 0.25) sellFraction = 1;
      else if (flow !== null && flow.sellSol > flow.buySol * 1.5 && flow.sellSol > 0.5 && gain < 0.2) sellFraction = 1;
      else if (s !== undefined && slot - s.lastTradeSlot > CFG.staleSlots && heldSlots > CFG.staleSlots) sellFraction = 1;
      else if (heldSlots > CFG.timeStopSlots && gain < CFG.timeStopMinGain) sellFraction = 1;
      else if (!meta.partialTaken && gain >= CFG.takeProfitGain) sellFraction = CFG.takeProfitFraction;

      if (sellFraction > 0) {
        const sellTokens = sellFraction >= 1
          ? holding.token_amount
          : (holding.token_amount * BigInt(Math.round(sellFraction * 100))) / 100n;
        if (sellTokens > 0n) {
          orders.push({ side: 'sell', mint, token_amount: sellTokens, max_slippage_bps: CFG.sellSlippageBps });
          pendingMints.add(mint);
          if (sellFraction >= 1) meta.exitGain = gain;
          else meta.partialOrdered = true;
          continue;
        }
      }

      // Pyramid while the run is confirmed and flow stays buy-dominant.
      const nextPyramid = CFG.pyramidGains[meta.pyramids];
      if (
        nextPyramid !== undefined &&
        gain >= nextPyramid &&
        flow !== null &&
        flow.buyShare >= 0.65 &&
        flow.netSol > 0.3 &&
        costSol < CFG.maxCoinCostSol &&
        freeCashSol > CFG.cashBufferSol + CFG.pyramidSol
      ) {
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        const addSol = Math.min(CFG.pyramidSol, capSol * 0.98, CFG.maxCoinCostSol - costSol);
        if (addSol >= 0.03) {
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(addSol * LAMPORTS)),
            max_slippage_bps: CFG.buySlippageBps,
          });
          pendingMints.add(mint);
          meta.pyramids++;
          freeCashSol -= addSol;
        }
      }
    }

    // ---- fresh entries: only coins touched this batch have fresh flow ----
    const slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (slotsFree > 0 && orders.length < maxOrders && freeCashSol > CFG.cashBufferSol + CFG.baseBuySol) {
      const loosen = loosenLevel(slot);
      const candidates: { mint: string; score: number; capSol: number }[] = [];
      for (const mint of touched) {
        if (state.positions.has(mint) || pendingMints.has(mint) || metas.has(mint)) continue;
        const s = stats.get(mint);
        const curve = state.curves.get(mint);
        if (s === undefined || curve === undefined || curve.complete) continue;
        const realReserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const score = entryScore(s, slot, realReserveSol, loosen);
        if (score === null) continue;
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        if (capSol < 0.025) continue;
        candidates.push({ mint, score, capSol });
      }
      // Best score first; mint order breaks ties so runs are byte-identical.
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

      let opened = 0;
      for (const c of candidates) {
        if (opened >= Math.min(slotsFree, 2) || orders.length >= maxOrders) break;
        const strength = Math.min(Math.max((c.score - 2) / 6, 0), 1);
        const sizeSol = Math.min(
          CFG.baseBuySol + strength * (CFG.maxBuySol - CFG.baseBuySol),
          c.capSol * 0.98,
        );
        if (sizeSol < 0.025 || freeCashSol - sizeSol < CFG.cashBufferSol) continue;
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: BigInt(Math.floor(sizeSol * LAMPORTS)),
          max_slippage_bps: CFG.buySlippageBps,
        });
        pendingMints.add(c.mint);
        freeCashSol -= sizeSol;
        const s = stats.get(c.mint);
        if (s !== undefined) s.entries++;
        metas.set(c.mint, {
          entrySlot: slot,
          peakPrice: s?.lastPrice ?? 0,
          partialTaken: false,
          partialOrdered: false,
          pyramids: 0,
          exitGain: 0,
        });
        opened++;
      }
    }

    // ---- drop long-dead mint stats so memory stays bounded ----
    if (stats.size > 2500 && batch.seq % 2000 === 0) {
      for (const [mint, s] of stats) {
        if (!state.positions.has(mint) && slot - s.lastTradeSlot > 30000) stats.delete(mint);
      }
    }

    return orders.slice(0, maxOrders);
  },
});
