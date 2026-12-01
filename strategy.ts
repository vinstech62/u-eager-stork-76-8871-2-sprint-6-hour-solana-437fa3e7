// Sprint 6-hour Solana memecoin paper-trading strategy, round 2.
//
// Payoff shape: fat-tail trend following. Round 1 proved a tight
// take-profit (+10%) against a wider stop (-6%) loses on this data: with a
// ~19% win rate the capped winners cannot pay for the losers, and fees
// (~1.25% curve fee each way + 105k lamports per order) eat ~2.6% per round
// trip before anything else. The dev dataset says the tail is real — of the
// 619 coins with >= 12 trades, 90 reach 2x and 48 reach 3x from their
// trade-12 price, and the 12 coins that complete average 6.29x — but only
// 40/619 end above their first price, so most coins fade. This strategy
// therefore:
//
//   * buys confirmed early momentum with a small, roughly equal stake,
//   * cuts every loser fast on a tight stop (-3%),
//   * NEVER caps a winner with a fixed take-profit; instead a trailing stop
//     arms only after a big gain (+20%) and trails wide (12% below peak,
//     widening to 25% once the peak passes +100%, so true runners survive
//     normal pullbacks and can ride toward completion),
//   * frees a slot only when a position has stalled for a long time.
//
// All decisions are pure functions of the replayed state (no clock, no
// randomness, no network): two runs on the same data produce identical
// orders. Prices are bonding-curve prices, virtual_quote_reserves /
// virtual_token_reserves from post-trade reserves.

import type { Batch, BotState, BuyInput, OrderInput, SellInput } from './vendor/makefun-bot.ts';

export const LAMPORTS_PER_SOL = 1_000_000_000n;

export interface FatTailParams {
  /** Target SOL per buy (lamports), before the 1%-of-real-reserve cap. */
  stakeLamports: bigint;
  /** Smallest buy worth placing (lamports). */
  minBuyLamports: bigint;
  /** Smallest real SOL reserve a coin needs before we touch it. */
  minRealReserveLamports: bigint;
  /** Trades seen on a coin before it can be bought. */
  minTrades: number;
  /** Latest trade count at which a coin can still be entered (fresh only). */
  maxEntryTrades: number;
  /** Price rise over the last `momentumTrades` trades that triggers entry.
      0 disables the momentum filter (buy any fresh coin that passes the
      other filters). */
  momentumBps: number;
  /** Trades in the momentum lookback. */
  momentumTrades: number;
  /** Trades in the buy-pressure lookback. */
  pressureTrades: number;
  /** Minimum buy share of SOL volume in the pressure lookback (0..1).
      0 disables the pressure filter. */
  minBuyShare: number;
  /** Skip a coin already up more than this vs its first seen price. */
  maxRunUpBps: number;
  /** Skip a coin up more than this over the last `verticalTrades` trades. */
  maxVerticalBps: number;
  /** Trades in the vertical lookback. */
  verticalTrades: number;
  /** Sell when the position is down this much vs entry cost. No take-profit. */
  stopLossBps: number;
  /** Peak gain at which the trailing stop arms. */
  trailArmBps: number;
  /** Sell when price falls this far below the position's peak (armed). */
  trailDropBps: number;
  /** Peak gain above which the trail widens to `wideTrailDropBps`. */
  wideTrailPeakBps: number;
  /** Trail drop once the peak passes `wideTrailPeakBps`. */
  wideTrailDropBps: number;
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

export const DEFAULT_FAT_TAIL_PARAMS: FatTailParams = {
  stakeLamports: 100_000_000n,
  minBuyLamports: 20_000_000n,
  minRealReserveLamports: 500_000_000n,
  minTrades: 5,
  maxEntryTrades: 15,
  momentumBps: 0,
  momentumTrades: 6,
  pressureTrades: 15,
  minBuyShare: 0,
  maxRunUpBps: 6000,
  maxVerticalBps: 15000,
  verticalTrades: 30,
  stopLossBps: 1000,
  trailArmBps: 3000,
  trailDropBps: 1200,
  wideTrailPeakBps: 10000,
  wideTrailDropBps: 2500,
  stallSlots: 600,
  stallMaxGainBps: 500,
  pauseDrawdownBps: 2000,
  flattenDrawdownBps: 3500,
  buySlippageBps: 10000,
  sellSlippageBps: 10000,
};

interface TradeTick {
  slot: number;
  price: number;
  isBuy: boolean;
  sol: bigint;
}

interface CoinHistory {
  firstPrice: number;
  /** Recent ticks, oldest first, capped at MAX_TICKS. */
  ticks: TradeTick[];
  lastPrice: number;
  realReserve: bigint;
  trades: number;
  complete: boolean;
}

interface OpenPosition {
  entrySlot: number;
  /** Best gain vs entry cost seen so far (bps). */
  peakGainBps: number;
}

const MAX_TICKS = 48;

function curvePrice(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

/** Return in bps from `then` to `now`; 0 when either price is missing. */
function moveBps(now: number, then: number): number {
  if (then <= 0 || now <= 0) return 0;
  return Math.round(((now - then) / then) * 10000);
}

export interface FatTailStrategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

export function createFatTailStrategy(params: FatTailParams): FatTailStrategy {
  const history = new Map<string, CoinHistory>();
  const entered = new Set<string>();
  const open = new Map<string, OpenPosition>();
  let portfolioPeak = 0n;
  let flattened = false;

  function coinFor(mint: string): CoinHistory {
    let c = history.get(mint);
    if (c === undefined) {
      c = { firstPrice: 0, ticks: [], lastPrice: 0, realReserve: 0n, trades: 0, complete: false };
      history.set(mint, c);
    }
    return c;
  }

  function portfolioValueLamports(state: BotState): bigint {
    let value = state.cash;
    for (const [mint, pos] of state.positions) {
      const c = history.get(mint);
      if (c === undefined || c.lastPrice <= 0) continue;
      // tokens * price (lamports per token), computed in fixed point.
      value += (pos.token_amount * BigInt(Math.round(c.lastPrice * 1e12))) / 1_000_000_000_000n;
    }
    return value;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const caps = state.hello.caps;
    const txFee = state.txFeeLamports();

    // ---- absorb marks and events into per-coin history ----
    for (const m of batch.marks) {
      const c = history.get(m.mint);
      if (c === undefined) continue;
      const p = curvePrice(BigInt(m.virtual_quote_reserves), BigInt(m.virtual_token_reserves));
      if (p > 0) c.lastPrice = p;
      c.realReserve = BigInt(m.real_quote_reserves);
    }
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const c = coinFor(e.mint);
        const p = curvePrice(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (p > 0) {
          c.lastPrice = p;
          if (c.firstPrice === 0) c.firstPrice = p;
        }
        continue;
      }
      if (e.event === 'TradeEvent') {
        const c = coinFor(e.mint);
        const p = curvePrice(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (p > 0) {
          c.lastPrice = p;
          if (c.firstPrice === 0) c.firstPrice = p;
          c.ticks.push({ slot: e.slot, price: p, isBuy: e.is_buy, sol: BigInt(e.sol_amount) });
          if (c.ticks.length > MAX_TICKS) c.ticks.splice(0, c.ticks.length - MAX_TICKS);
        }
        c.realReserve = BigInt(e.real_quote_reserves);
        c.trades += 1;
        continue;
      }
      if (e.event === 'CompleteEvent') {
        const c = history.get(e.mint);
        if (c !== undefined) c.complete = true;
      }
    }

    // ---- portfolio drawdown guard ----
    const value = portfolioValueLamports(state);
    if (value > portfolioPeak) portfolioPeak = value;
    const drawdownBps =
      portfolioPeak > 0n ? Number(((portfolioPeak - value) * 10000n) / portfolioPeak) : 0;
    if (drawdownBps >= params.flattenDrawdownBps) flattened = true;
    const paused = flattened || drawdownBps >= params.pauseDrawdownBps;

    // ---- exits first: cut losers, trail winners, free stalled slots ----
    const closing = new Set<string>();
    for (const [mint, pos] of state.positions) {
      const c = history.get(mint);
      const p = c !== undefined ? c.lastPrice : 0;
      if (p <= 0) continue;
      const entryPrice = Number(pos.cost_lamports) / Number(pos.token_amount);
      if (entryPrice <= 0) continue;
      const gain = moveBps(p, entryPrice);
      let o = open.get(mint);
      if (o === undefined) {
        o = { entrySlot: batch.slot, peakGainBps: gain };
        open.set(mint, o);
      }
      if (gain > o.peakGainBps) o.peakGainBps = gain;
      const heldSlots = batch.slot - o.entrySlot;
      const drop = o.peakGainBps >= params.wideTrailPeakBps ? params.wideTrailDropBps : params.trailDropBps;
      let sell = false;
      if (flattened) sell = true;
      else if (gain <= -params.stopLossBps) sell = true;
      else if (o.peakGainBps >= params.trailArmBps && gain <= o.peakGainBps - drop) sell = true;
      else if (heldSlots >= params.stallSlots && gain <= params.stallMaxGainBps) sell = true;
      if (sell) {
        const out: SellInput = {
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: params.sellSlippageBps,
        };
        orders.push(out);
        closing.add(mint);
      }
    }
    for (const m of closing) open.delete(m);

    // ---- entries: coins that traded in this batch, in event order ----
    if (!paused) {
      let free = state.freeCashLamports();
      let slotsLeft = caps.max_open_positions - state.committedPositionCount();
      const touched = new Set<string>();
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent') continue;
        const mint = e.mint;
        if (touched.has(mint)) continue;
        touched.add(mint);
        if (orders.length >= caps.max_orders_per_batch) break;
        if (slotsLeft <= 0) break;
        if (entered.has(mint)) continue;
        if (state.positions.has(mint)) continue;
        const c = history.get(mint);
        if (c === undefined || c.complete) continue;
        if (c.trades < params.minTrades || c.trades > params.maxEntryTrades) continue;
        if (c.realReserve < params.minRealReserveLamports) continue;
        const n = c.ticks.length;
        if (n < params.momentumTrades) continue;
        const now = c.ticks[n - 1].price;
        if (params.momentumBps > 0 && moveBps(now, c.ticks[n - params.momentumTrades].price) < params.momentumBps) continue;
        if (moveBps(now, c.firstPrice) > params.maxRunUpBps) continue;
        if (n >= params.verticalTrades && moveBps(now, c.ticks[n - params.verticalTrades].price) > params.maxVerticalBps) continue;
        // Buy pressure over the pressure lookback (skipped when disabled).
        const start = Math.max(0, n - params.pressureTrades);
        let buyVol = 0n;
        let allVol = 0n;
        for (let i = start; i < n; i++) {
          const t = c.ticks[i];
          allVol += t.sol;
          if (t.isBuy) buyVol += t.sol;
        }
        if (allVol === 0n) continue;
        if (params.minBuyShare > 0 && Number(buyVol) / Number(allVol) < params.minBuyShare) continue;
        // Size: target stake, capped at 1% of real reserve (harness cap).
        const cap = state.maxBuyLamports(mint);
        if (cap < params.minBuyLamports) continue;
        const amount = cap < params.stakeLamports ? cap : params.stakeLamports;
        if (free < amount + txFee) continue;
        const buy: BuyInput = {
          side: 'buy',
          mint,
          quote_lamports: amount,
          max_slippage_bps: params.buySlippageBps,
        };
        orders.push(buy);
        entered.add(mint);
        free -= amount + txFee;
        slotsLeft -= 1;
      }
    }

    // ---- housekeeping: forget positions no longer held ----
    for (const mint of [...open.keys()]) {
      if (!state.positions.has(mint)) open.delete(mint);
    }
    return orders;
  }

  return { onBatch };
}
