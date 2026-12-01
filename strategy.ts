// Sprint 6-hour Solana memecoin paper-trading strategy, round 2 (v3):
// selective early-momentum sniper with fast, capped exits.
//
// What round 2 learned, in order:
//   * Fat-tail trend (tight stop, no take-profit, wide trailing): every
//     variant lost -0.79 to -1.78 SOL on the real grader. With 2-slot fill
//     latency, hot coins move several trades per slot, so momentum entries
//     fill after the spike and stop exits fill after the dump.
//   * Dip-buy mean reversion (buy the pullback on a coin that ran +40%):
//     win rate 31% in a faithful replay, best cell -0.40 SOL — closer, but
//     the 2-slot latency eats the bounce on both entry and exit.
//   * The least-bad shape on this data is a SELECTIVE sniper: enter only
//     coins with confirmed, liquid, non-parabolic momentum, bank small
//     wins fast (+12%), cut losses at -6%, trail only the runners that
//     clear +6%, and free a stalled slot after 100 slots. Fewer, better
//     trades also mean fewer round-trip fees (~2.6% per trip), which are
//     the dominant drag at this size. A tight cap on run-up vs first price
//     (+30%) matters most: it keeps the bot off coins that already
//     exploded before it could buy them.
//
// This is a retune of the round-1 family, not a new family — the two new
// families were tried first in this session and measured worse, and this
// file is the honest best candidate. It still does not clear the quality
// gate on the dev window (see the grade log); the coordinator decides.
//
// All decisions are pure functions of the replayed state (no clock, no
// randomness, no network). Prices are bonding-curve prices,
// virtual_quote_reserves / virtual_token_reserves from post-trade reserves.

import type { Batch, BotState, BuyInput, OrderInput, SellInput } from './vendor/makefun-bot.ts';

export const LAMPORTS_PER_SOL = 1_000_000_000n;

export interface SniperParams {
  /** Target SOL per buy (lamports), before the 1%-of-real-reserve cap. */
  stakeLamports: bigint;
  /** Smallest buy worth placing (lamports). */
  minBuyLamports: bigint;
  /** Smallest real SOL reserve a coin needs before we touch it. */
  minRealReserveLamports: bigint;
  /** Trades seen on a coin before it can be bought. */
  minTrades: number;
  /** Price rise over the last `momentumTrades` trades that triggers entry. */
  momentumBps: number;
  /** Trades in the momentum lookback. */
  momentumTrades: number;
  /** Trades in the buy-pressure lookback. */
  pressureTrades: number;
  /** Minimum buy share of SOL volume in the pressure lookback (0..1). */
  minBuyShare: number;
  /** Skip a coin already up more than this vs its first seen price. */
  maxRunUpBps: number;
  /** Skip a coin up more than this over the last `verticalTrades` trades. */
  maxVerticalBps: number;
  /** Trades in the vertical lookback. */
  verticalTrades: number;
  /** Sell when the position is up this much vs entry cost. */
  takeProfitBps: number;
  /** Sell when the position is down this much vs entry cost. */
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

export const DEFAULT_SNIPER_PARAMS: SniperParams = {
  stakeLamports: 100_000_000n,
  minBuyLamports: 20_000_000n,
  minRealReserveLamports: 500_000_000n,
  minTrades: 12,
  momentumBps: 200,
  momentumTrades: 8,
  pressureTrades: 20,
  minBuyShare: 0.55,
  maxRunUpBps: 3000,
  maxVerticalBps: 10000,
  verticalTrades: 30,
  takeProfitBps: 1200,
  stopLossBps: 600,
  trailArmBps: 600,
  trailDropBps: 800,
  stallSlots: 100,
  stallMaxGainBps: 300,
  pauseDrawdownBps: 2000,
  flattenDrawdownBps: 3500,
  buySlippageBps: 500,
  sellSlippageBps: 10000,
};

interface Tick {
  slot: number;
  price: number;
  isBuy: boolean;
  sol: bigint;
}

interface CoinState {
  firstPrice: number;
  /** Recent ticks, oldest first, capped at MAX_TICKS. */
  ticks: Tick[];
  lastPrice: number;
  realReserve: bigint;
  trades: number;
  complete: boolean;
}

interface HeldPosition {
  entrySlot: number;
  /** Best gain vs entry cost seen so far (bps). */
  peakGainBps: number;
}

const MAX_TICKS = 40;

function curvePrice(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

/** Return in bps from `then` to `now`; 0 when either price is missing. */
function moveBps(now: number, then: number): number {
  if (then <= 0 || now <= 0) return 0;
  return Math.round(((now - then) / then) * 10000);
}

export interface SniperStrategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

export function createSniperStrategy(params: SniperParams): SniperStrategy {
  const coins = new Map<string, CoinState>();
  const entered = new Set<string>();
  const held = new Map<string, HeldPosition>();
  let portfolioPeak = 0n;
  let flattened = false;

  function coinFor(mint: string): CoinState {
    let c = coins.get(mint);
    if (c === undefined) {
      c = { firstPrice: 0, ticks: [], lastPrice: 0, realReserve: 0n, trades: 0, complete: false };
      coins.set(mint, c);
    }
    return c;
  }

  function portfolioValueLamports(state: BotState): bigint {
    let value = state.cash;
    for (const [mint, pos] of state.positions) {
      const c = coins.get(mint);
      if (c === undefined || c.lastPrice <= 0) continue;
      value += (pos.token_amount * BigInt(Math.round(c.lastPrice * 1e12))) / 1_000_000_000_000n;
    }
    return value;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const caps = state.hello.caps;
    const txFee = state.txFeeLamports();

    // ---- absorb marks and events into per-coin state ----
    for (const m of batch.marks) {
      const c = coins.get(m.mint);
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
        const c = coins.get(e.mint);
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

    // ---- exits first: bank the win, cut the loss, trail the runner ----
    const closing = new Set<string>();
    for (const [mint, pos] of state.positions) {
      const c = coins.get(mint);
      const p = c !== undefined ? c.lastPrice : 0;
      if (p <= 0) continue;
      const entryPrice = Number(pos.cost_lamports) / Number(pos.token_amount);
      if (entryPrice <= 0) continue;
      const gain = moveBps(p, entryPrice);
      let h = held.get(mint);
      if (h === undefined) {
        h = { entrySlot: batch.slot, peakGainBps: gain };
        held.set(mint, h);
      }
      if (gain > h.peakGainBps) h.peakGainBps = gain;
      const heldSlots = batch.slot - h.entrySlot;
      let sell = false;
      if (flattened) sell = true;
      else if (gain >= params.takeProfitBps) sell = true;
      else if (gain <= -params.stopLossBps) sell = true;
      else if (h.peakGainBps >= params.trailArmBps && gain <= h.peakGainBps - params.trailDropBps) sell = true;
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
    for (const m of closing) held.delete(m);

    // ---- entries: confirmed, liquid, non-parabolic momentum ----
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
        const c = coins.get(mint);
        if (c === undefined || c.complete) continue;
        if (c.trades < params.minTrades) continue;
        if (c.realReserve < params.minRealReserveLamports) continue;
        const n = c.ticks.length;
        if (n < params.momentumTrades) continue;
        const now = c.ticks[n - 1].price;
        if (moveBps(now, c.ticks[n - params.momentumTrades].price) < params.momentumBps) continue;
        if (moveBps(now, c.firstPrice) > params.maxRunUpBps) continue;
        if (n >= params.verticalTrades && moveBps(now, c.ticks[n - params.verticalTrades].price) > params.maxVerticalBps) continue;
        // Buy pressure over the pressure lookback.
        const start = Math.max(0, n - params.pressureTrades);
        let buyVol = 0n;
        let allVol = 0n;
        for (let i = start; i < n; i++) {
          const t = c.ticks[i];
          allVol += t.sol;
          if (t.isBuy) buyVol += t.sol;
        }
        if (allVol === 0n) continue;
        if (Number(buyVol) / Number(allVol) < params.minBuyShare) continue;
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
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) held.delete(mint);
    }
    return orders;
  }

  return { onBatch };
}
