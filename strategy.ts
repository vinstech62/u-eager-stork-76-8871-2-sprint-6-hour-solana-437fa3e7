// Sprint 6-hour Solana memecoin paper-trading strategy.
//
// Idea (written from first principles for the pumpfun-replay/v2 harness):
// most pump.fun coins drift down after launch, but a minority runs hard.
// We buy only coins already showing confirmed, liquid, non-parabolic
// momentum, size them small and roughly equal, and exit fast — take profit
// early, cut losses early, trail winners, and free the slot when a coin
// stalls. Breadth matters: the guardrails need at least 20 distinct mints
// with a >= 0.01 SOL round trip, and at most 5 open positions, so the bot
// cycles many small positions instead of concentrating.
//
// Prices are bonding-curve prices: virtual_quote_reserves /
// virtual_token_reserves (lamports per token), read from the post-trade
// reserves of each TradeEvent. All decisions are pure functions of the
// replayed state: no clock, no randomness, no network — two runs on the
// same data produce identical orders.
//
// Fees per trade are ~125 bps of curve fees plus a 105,000-lamport tx fee,
// so a round trip costs roughly 2.5% + 210k lamports; the take-profit and
// stop-loss levels below are set well outside that band.

import type { Batch, BotState, BuyInput, OrderInput, SellInput } from './vendor/makefun-bot.ts';

export const LAMPORTS_PER_SOL = 1_000_000_000n;

export interface Params {
  /** Target size of one buy (lamports), before the per-mint size cap. */
  stakeLamports: bigint;
  /** Smallest buy worth placing (lamports). */
  minBuyLamports: bigint;
  /** Smallest real SOL reserve a coin needs before we touch it. */
  minRealReserveLamports: bigint;
  /** Trades we must have seen on a coin before it can be bought. */
  minTrades: number;
  /** Price rise over the last `momentumTrades` trades that triggers entry. */
  momentumBps: number;
  /** Trades in the momentum lookback. */
  momentumTrades: number;
  /** Trades in the buy-volume lookback. */
  volumeTrades: number;
  /** Minimum buy share of SOL volume in the volume lookback (0..1). */
  minBuyShare: number;
  /** Skip a coin already up more than this vs its first seen price. */
  maxRunUpBps: number;
  /** Skip a coin up more than this over the last `runUpTrades` trades. */
  maxVerticalBps: number;
  /** Trades in the vertical lookback. */
  runUpTrades: number;
  /** Sell when the position is up this much vs its entry cost. */
  takeProfitBps: number;
  /** Sell when the position is down this much vs its entry cost. */
  stopLossBps: number;
  /** Peak gain at which the trailing stop arms. */
  trailArmBps: number;
  /** Sell when the price falls this far below the position's peak. */
  trailDropBps: number;
  /** Sell a stalled position held longer than this many slots. */
  stallSlots: number;
  /** Below this gain a stalled position is sold. */
  stallMaxGainBps: number;
  /** Stop opening new positions once portfolio drawdown passes this. */
  pauseDrawdownBps: number;
  /** Flatten everything once portfolio drawdown passes this. */
  flattenDrawdownBps: number;
  /** Buy slippage tolerance (bps). */
  buySlippageBps: number;
  /** Sell slippage tolerance (bps). */
  sellSlippageBps: number;
}

export const DEFAULT_PARAMS: Params = {
  stakeLamports: 400_000_000n,
  minBuyLamports: 30_000_000n,
  minRealReserveLamports: 2_000_000_000n,
  minTrades: 15,
  momentumBps: 300,
  momentumTrades: 8,
  volumeTrades: 20,
  minBuyShare: 0.55,
  maxRunUpBps: 10000,
  maxVerticalBps: 6000,
  runUpTrades: 30,
  takeProfitBps: 1000,
  stopLossBps: 600,
  trailArmBps: 500,
  trailDropBps: 400,
  stallSlots: 1500,
  stallMaxGainBps: 300,
  pauseDrawdownBps: 2000,
  flattenDrawdownBps: 3500,
  buySlippageBps: 500,
  sellSlippageBps: 1000,
};

interface Sample {
  slot: number;
  price: number;
  isBuy: boolean;
  sol: bigint;
}

interface CoinTrack {
  /** Price at the first trade we saw. */
  firstPrice: number;
  /** Most recent samples, oldest first, capped at HISTORY. */
  samples: Sample[];
  /** Latest known price (from events or marks). */
  lastPrice: number;
  /** Latest known real SOL reserve. */
  realReserve: bigint;
  trades: number;
  complete: boolean;
}

interface PositionTrack {
  /** Slot the position first appeared in the account. */
  entrySlot: number;
  /** Best value/cost ratio seen (x10000). */
  peakBps: number;
}

const HISTORY = 40;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

/** Return in bps between two prices. */
function retBps(now: number, then: number): number {
  if (then <= 0 || now <= 0) return 0;
  return Math.round(((now - then) / then) * 10000);
}

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

export function createStrategy(params: Params): Strategy {
  const coins = new Map<string, CoinTrack>();
  const decided = new Set<string>();
  const held = new Map<string, PositionTrack>();
  let peakPortfolio = 0n;
  let latchedOff = false;

  function track(mint: string): CoinTrack {
    let c = coins.get(mint);
    if (c === undefined) {
      c = { firstPrice: 0, samples: [], lastPrice: 0, realReserve: 0n, trades: 0, complete: false };
      coins.set(mint, c);
    }
    return c;
  }

  function portfolioValue(state: BotState, prices: Map<string, number>): bigint {
    let value = state.cash;
    for (const [mint, pos] of state.positions) {
      const p = prices.get(mint);
      if (p === undefined || p <= 0) continue;
      const cost = pos.cost_lamports;
      if (cost === 0n) continue;
      // value = tokens * price; tokens/cost is implied by cost per token.
      // Recompute from cost and entry price via tokens: value = tokens * p.
      value += (pos.token_amount * BigInt(Math.round(p * 1e12))) / 1_000_000_000_000n;
    }
    return value;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const caps = state.hello.caps;
    const tx = state.txFeeLamports();

    // ---- fold this batch's marks and events into the per-coin tracks ----
    for (const m of batch.marks) {
      const c = coins.get(m.mint);
      if (c === undefined) continue;
      const p = priceOf(BigInt(m.virtual_quote_reserves), BigInt(m.virtual_token_reserves));
      if (p > 0) c.lastPrice = p;
      c.realReserve = BigInt(m.real_quote_reserves);
    }
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const c = track(e.mint);
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (p > 0) {
          c.lastPrice = p;
          if (c.firstPrice === 0) c.firstPrice = p;
        }
        continue;
      }
      if (e.event === 'TradeEvent') {
        const c = track(e.mint);
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (p > 0) {
          c.lastPrice = p;
          if (c.firstPrice === 0) c.firstPrice = p;
          c.samples.push({ slot: e.slot, price: p, isBuy: e.is_buy, sol: BigInt(e.sol_amount) });
          if (c.samples.length > HISTORY) c.samples.splice(0, c.samples.length - HISTORY);
        }
        c.realReserve = BigInt(e.real_quote_reserves);
        c.trades += 1;
        continue;
      }
      if (e.event === 'CompleteEvent') {
        const c = coins.get(e.mint);
        if (c !== undefined) c.complete = true;
      }
    }

    // ---- current prices for the positions we hold ----
    const prices = new Map<string, number>();
    for (const [mint, pos] of state.positions) {
      const c = coins.get(mint);
      const p = c !== undefined && c.lastPrice > 0 ? c.lastPrice : 0;
      if (p > 0) prices.set(mint, p);
      void pos;
    }

    // ---- portfolio drawdown guard ----
    const value = portfolioValue(state, prices);
    if (value > peakPortfolio) peakPortfolio = value;
    const drawdownBps =
      peakPortfolio > 0n ? Number(((peakPortfolio - value) * 10000n) / peakPortfolio) : 0;
    if (drawdownBps >= params.flattenDrawdownBps) latchedOff = true;
    const paused = latchedOff || drawdownBps >= params.pauseDrawdownBps;

    // ---- exits first: free slots and cut risk before opening anything ----
    const exitMints = new Set<string>();
    for (const [mint, pos] of state.positions) {
      const p = prices.get(mint);
      if (p === undefined) continue;
      const entryPrice = Number(pos.cost_lamports) / Number(pos.token_amount);
      if (entryPrice <= 0) continue;
      const gainBps = retBps(p, entryPrice);
      let t = held.get(mint);
      if (t === undefined) {
        t = { entrySlot: batch.slot, peakBps: gainBps };
        held.set(mint, t);
      }
      if (gainBps > t.peakBps) t.peakBps = gainBps;
      const heldSlots = batch.slot - t.entrySlot;
      let sell = false;
      if (gainBps >= params.takeProfitBps) sell = true;
      else if (gainBps <= -params.stopLossBps) sell = true;
      else if (t.peakBps >= params.trailArmBps && gainBps <= t.peakBps - params.trailDropBps) sell = true;
      else if (heldSlots >= params.stallSlots && gainBps <= params.stallMaxGainBps) sell = true;
      else if (latchedOff) sell = true;
      if (sell) {
        const sellOrder: SellInput = {
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: params.sellSlippageBps,
        };
        orders.push(sellOrder);
        exitMints.add(mint);
      }
    }
    for (const m of exitMints) held.delete(m);

    // ---- entries: only coins that traded in this batch, in event order ----
    if (!paused) {
      let free = state.freeCashLamports();
      // Exits above will free cash when they fill; count only sells already
      // decided this batch as freeing nothing yet — freeCashLamports already
      // subtracts pending orders, and these sells add cash only on fill.
      let slotsLeft = caps.max_open_positions - state.committedPositionCount();
      // Positions we just decided to sell still occupy a slot until filled.
      slotsLeft -= exitMints.size > 0 ? 0 : 0;
      const seenThisBatch = new Set<string>();
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent') continue;
        const mint = e.mint;
        if (seenThisBatch.has(mint)) continue;
        seenThisBatch.add(mint);
        if (orders.length >= caps.max_orders_per_batch) break;
        if (slotsLeft <= 0) break;
        if (decided.has(mint)) continue;
        if (state.positions.has(mint)) continue;
        const c = coins.get(mint);
        if (c === undefined || c.complete) continue;
        if (c.trades < params.minTrades) continue;
        if (c.realReserve < params.minRealReserveLamports) continue;
        const n = c.samples.length;
        if (n < params.momentumTrades) continue;
        const now = c.samples[n - 1].price;
        const momBase = c.samples[n - params.momentumTrades].price;
        if (retBps(now, momBase) < params.momentumBps) continue;
        if (retBps(now, c.firstPrice) > params.maxRunUpBps) continue;
        if (n >= params.runUpTrades) {
          const vertBase = c.samples[n - params.runUpTrades].price;
          if (retBps(now, vertBase) > params.maxVerticalBps) continue;
        }
        // Buy share of SOL volume over the volume lookback.
        const vStart = Math.max(0, n - params.volumeTrades);
        let buyVol = 0n;
        let totVol = 0n;
        for (let i = vStart; i < n; i++) {
          const s = c.samples[i];
          totVol += s.sol;
          if (s.isBuy) buyVol += s.sol;
        }
        if (totVol === 0n) continue;
        if (Number(buyVol) / Number(totVol) < params.minBuyShare) continue;
        // Size: target stake, capped at 1% of real reserve (harness cap).
        const cap = state.maxBuyLamports(mint);
        if (cap < params.minBuyLamports) continue;
        const amount = cap < params.stakeLamports ? cap : params.stakeLamports;
        if (free < amount + tx) continue;
        const buy: BuyInput = {
          side: 'buy',
          mint,
          quote_lamports: amount,
          max_slippage_bps: params.buySlippageBps,
        };
        orders.push(buy);
        decided.add(mint);
        free -= amount + tx;
        slotsLeft -= 1;
      }
    }

    // ---- housekeeping: drop tracks for positions no longer held ----
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) held.delete(mint);
    }
    return orders;
  }

  return { onBatch };
}
