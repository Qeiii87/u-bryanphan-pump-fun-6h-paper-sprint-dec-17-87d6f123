// Pump.fun 6H paper sprint bot: confirmed momentum with pyramiding and a trailing exit.
//
// Idea, in plain terms. Most new pump.fun coins die within minutes, and buying every launch
// pays the curve fee (about 1.25% a side) on a pile of losers. So this bot waits. A coin only
// becomes a candidate once it is a few minutes old, holds a few SOL of real reserve, and its
// recent tape shows broad, still-accelerating buy pressure: net SOL flowing in over the last
// few minutes, several distinct buyers (no single wallet dominating), sells small next to
// buys, and the price up moderately and sitting near its window high. That is the textbook
// momentum-confirmation filter: pay a worse price than the snipers, in exchange for evidence
// that strangers actually want the coin.
//
// Sizing follows the same logic. The first buy is small. While the price holds at or above the
// last buy and net flow stays positive, the bot pyramids in equal steps up to a fixed stake
// cap, so false starts cost little and genuine runners end up with real size. Every buy also
// respects the harness cap of 1% of the coin's real SOL reserve per reply.
//
// Exits are mechanical and quick: an 8% stop loss against cost, a 20% take-profit scalp, a
// trailing stop once the position has run, a flow-reversal exit, a stagnation exit, and a hard time
// limit. Selling is always the whole position; partial exits would pay extra transaction fees
// and leave dust that the end-of-window flatten has to clean up.
//
// The guardrail needs round trips of at least 0.01 SOL on at least 20 coins, so if the pace of
// completed plus open round trips falls behind what a six-hour window needs, the entry filter
// relaxes one notch and the probe size shrinks. Risk stays bounded either way: at most five
// open positions (the harness cap), a fixed stake cap per coin, and new entries stop entirely
// if the account is ever down a quarter from its starting capital.
//
// Deterministic: no clock, no randomness, no environment reads. Iteration is over
// insertion-ordered maps fed by the batch stream, and every threshold is a round number chosen
// for plausibility rather than fitted to the dev window.

import { LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

// ---- round-number parameters -------------------------------------------------------------
const WINDOW_SLOTS = 1500; // tape lookback, roughly five minutes of slots
const RECENT_SLOTS = 300; // "still flowing" sub-window, roughly one minute
const MIN_AGE_SLOTS = 1000; // ignore the first minutes: bundled launches dump there
const MIN_REAL_SOL = 3; // real reserve floor: below this the 1% cap makes buys dust
const MAX_REAL_SOL = 70; // near completion the remaining upside no longer pays the fees
const MIN_NET_SOL = 1.0; // net inflow over the window for a full-size entry
const RELAXED_NET_SOL = 0.4; // net inflow when behind the round-trip pace
const MIN_BUYS = 8;
const MIN_BUYERS = 5;
const MIN_PRICE_UP = 0.1; // price must be up at least 10% over the window
const MAX_PRICE_UP = 0.5; // ...but not already vertical inside one window
const NEAR_HIGH = 0.95; // price at least 95% of the window high
const MAX_BUYER_SHARE = 0.4; // no single wallet over 40% of the window's buy SOL
const MAX_SELL_RATIO = 0.3; // sell SOL at most 30% of buy SOL in the window
const FIRST_BUY_SOL = 0.05;
const ADD_BUY_SOL = 0.05;
const PROBE_BUY_SOL = 0.03;
const MAX_STAKE_SOL = 0.2; // total cost cap per coin, pyramiding included
const MIN_BUY_SOL = 0.015; // below this, fees eat the trade; also clears the 0.01 guardrail
const ADD_GAP_SLOTS = 150; // spacing between pyramid steps
const STOP_LOSS = 0.08; // sell whole position at -8% against cost
const TRAIL_ARM = 0.15; // trailing stop arms after a solid run
const TRAIL_DROP = 0.08; // ...and exits on an 8% fall from the peak price
const STAGNANT_SLOTS = 3000; // held this long with under +3% to show: leave
const STAGNANT_GAIN = 0.03;
const MAX_HOLD_SLOTS = 8000; // hard time limit, roughly fifty minutes
const COOLDOWN_SLOTS = 3000; // after an exit, leave the coin alone a while
const MAX_ENTRIES_PER_COIN = 2;
const BUY_SLIPPAGE_BPS = 1000;
const SELL_SLIPPAGE_BPS = 10_000; // an exit that must happen should not be refused
const PACE_CHECK_SLOTS = 12_000; // from here on, check the 20-coin pace
const TAKE_PROFIT = 0.2; // lock in a solid scalp rather than give it back
const ADD_MIN_GAIN = 0.1; // pyramid only into a position already up 10%

interface TapeTrade {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface CoinWatch {
  createdSlot: number | null;
  tape: TapeTrade[];
  lastTradeSlot: number;
  entries: number;
  cooldownUntil: number;
}

interface OpenTrade {
  firstBuySlot: number;
  lastBuySlot: number;
  lastBuyPrice: number;
  peakPrice: number;
  adds: number;
  probe: boolean;
  sellSent: boolean;
}

const watches = new Map<string, CoinWatch>();
const open = new Map<string, OpenTrade>();
const roundTripped = new Set<string>();
const boughtEnough = new Set<string>();
let firstSlot = -1;
let startCapital = 0n;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  // Scale both sides down before converting so the float keeps useful precision.
  return Number(virtualQuote / 1000n) / Number(virtualToken / 1000n + 1n);
}

function watchFor(mint: string): CoinWatch {
  let w = watches.get(mint);
  if (w === undefined) {
    w = { createdSlot: null, tape: [], lastTradeSlot: -1, entries: 0, cooldownUntil: -1 };
    watches.set(mint, w);
  }
  return w;
}

interface WindowStats {
  netSol: number;
  recentNetSol: number;
  buys: number;
  buyers: number;
  sellRatio: number;
  topBuyerShare: number;
  priceUp: number;
  nearHighRatio: number;
}

function windowStats(w: CoinWatch, nowSlot: number, priceNow: number): WindowStats | null {
  const from = nowSlot - WINDOW_SLOTS;
  const recentFrom = nowSlot - RECENT_SLOTS;
  let buySol = 0;
  let sellSol = 0;
  let recentNet = 0;
  let buys = 0;
  let high = 0;
  let startPrice = 0;
  const byBuyer = new Map<string, number>();
  for (const t of w.tape) {
    if (t.slot < from) continue;
    if (startPrice === 0) startPrice = t.price;
    if (t.price > high) high = t.price;
    if (t.isBuy) {
      buySol += t.sol;
      buys += 1;
      byBuyer.set(t.user, (byBuyer.get(t.user) ?? 0) + t.sol);
      if (t.slot >= recentFrom) recentNet += t.sol;
    } else {
      sellSol += t.sol;
      if (t.slot >= recentFrom) recentNet -= t.sol;
    }
  }
  if (buys === 0 || startPrice === 0 || high === 0) return null;
  let top = 0;
  for (const v of byBuyer.values()) if (v > top) top = v;
  return {
    netSol: buySol - sellSol,
    recentNetSol: recentNet,
    buys,
    buyers: byBuyer.size,
    sellRatio: buySol > 0 ? sellSol / buySol : 1,
    topBuyerShare: buySol > 0 ? top / buySol : 1,
    priceUp: priceNow / startPrice - 1,
    nearHighRatio: priceNow / high,
  };
}

function passesEntry(stats: WindowStats, relaxed: boolean): boolean {
  const minNet = relaxed ? RELAXED_NET_SOL : MIN_NET_SOL;
  const minBuys = relaxed ? 5 : MIN_BUYS;
  const minBuyers = relaxed ? 4 : MIN_BUYERS;
  if (stats.netSol < minNet) return false;
  if (stats.recentNetSol <= 0) return false;
  if (stats.buys < minBuys || stats.buyers < minBuyers) return false;
  if (stats.priceUp < MIN_PRICE_UP || stats.priceUp > MAX_PRICE_UP) return false;
  if (stats.nearHighRatio < NEAR_HIGH) return false;
  if (stats.topBuyerShare > MAX_BUYER_SHARE) return false;
  if (stats.sellRatio > MAX_SELL_RATIO) return false;
  return true;
}

function equityLamports(state: BotState): bigint {
  let total = state.cash;
  for (const [mint, holding] of state.positions) {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.virtual_token_reserves === 0n) continue;
    total += (holding.token_amount * curve.virtual_quote_reserves) / curve.virtual_token_reserves;
  }
  return total;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const now = batch.slot;
  if (firstSlot < 0) {
    firstSlot = now;
    startCapital = BigInt(state.hello.capital.lamports);
  }
  const caps = state.hello.caps;
  const orders: OrderInput[] = [];
  const touched = new Set<string>();

  // Feed the tape and note round trips from our own fills.
  for (const e of batch.events) {
    touched.add(e.mint);
    const w = watchFor(e.mint);
    if (e.event === 'CreateEvent') {
      w.createdSlot = e.slot;
    } else if (e.event === 'TradeEvent') {
      w.lastTradeSlot = e.slot;
      w.tape.push({
        slot: e.slot,
        isBuy: e.is_buy,
        sol: Number(BigInt(e.quote_amount)) / 1e9,
        user: e.user,
        price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
      });
      while (w.tape.length > 0 && w.tape[0].slot < now - WINDOW_SLOTS) w.tape.shift();
    }
  }
  for (const f of batch.fills) {
    if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
    if (f.side === 'buy' && BigInt(f.quote_lamports) >= LAMPORTS_PER_SOL / 100n) {
      boughtEnough.add(f.mint);
    }
    if (f.side === 'sell' && boughtEnough.has(f.mint)) roundTripped.add(f.mint);
  }

  // Forget coins that are done, stale and not held, so the maps stay small.
  if (batch.seq % 200 === 0) {
    for (const [mint, w] of watches) {
      const curve = state.curves.get(mint);
      const stale = now - w.lastTradeSlot > 20_000 && w.lastTradeSlot >= 0;
      if ((curve?.complete || stale) && !state.positions.has(mint) && !open.has(mint)) {
        watches.delete(mint);
      }
    }
  }

  let free = state.freeCashLamports();
  const tx = state.txFeeLamports();
  const pendingMints = new Set<string>();
  for (const p of state.pending.values()) pendingMints.add(p.order.mint);

  // ---- exits first: freeing a slot matters more than opening a new coin -------------------
  for (const [mint, trade] of open) {
    const holding = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (curve?.complete) {
      open.delete(mint);
      continue;
    }
    if (holding === undefined) {
      // Buy may still be in flight; if nothing is pending and nothing held, it failed.
      if (!pendingMints.has(mint) && now - trade.lastBuySlot > 10) open.delete(mint);
      continue;
    }
    if (curve === undefined || trade.sellSent || pendingMints.has(mint)) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price > trade.peakPrice) trade.peakPrice = price;
    const value =
      curve.virtual_token_reserves === 0n
        ? 0n
        : (holding.token_amount * curve.virtual_quote_reserves) / curve.virtual_token_reserves;
    const cost = holding.cost_lamports;
    const gain = cost > 0n ? Number(value) / Number(cost) - 1 : 0;
    const heldSlots = now - trade.firstBuySlot;
    const trailHit =
      trade.peakPrice > 0 &&
      price / trade.lastBuyPrice - 1 >= 0 &&
      gain >= 0 &&
      price <= trade.peakPrice * (1 - TRAIL_DROP) &&
      trade.peakPrice / trade.lastBuyPrice - 1 >= TRAIL_ARM;
    const flowStats = windowStats(watchFor(mint), now, price);
    const flowReversed = flowStats !== null && flowStats.recentNetSol < -0.75 && gain < 0.05;
    const shouldSell =
      gain >= TAKE_PROFIT ||
      flowReversed ||
      gain <= -STOP_LOSS ||
      trailHit ||
      heldSlots >= MAX_HOLD_SLOTS ||
      (heldSlots >= STAGNANT_SLOTS && gain < STAGNANT_GAIN);
    if (shouldSell && orders.length < caps.max_orders_per_batch) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      trade.sellSent = true;
      const w = watchFor(mint);
      w.cooldownUntil = now + COOLDOWN_SLOTS;
      open.delete(mint);
    }
  }

  // ---- pyramid adds into strength ----------------------------------------------------------
  for (const [mint, trade] of open) {
    if (orders.length >= caps.max_orders_per_batch) break;
    if (trade.probe || trade.sellSent || pendingMints.has(mint)) continue;
    const holding = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (holding === undefined || curve === undefined || curve.complete) continue;
    if (now - trade.lastBuySlot < ADD_GAP_SLOTS) continue;
    const spentSol = Number(holding.cost_lamports) / 1e9;
    if (spentSol >= MAX_STAKE_SOL - 0.01) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    const valueNow =
      curve.virtual_token_reserves === 0n
        ? 0n
        : (holding.token_amount * curve.virtual_quote_reserves) / curve.virtual_token_reserves;
    if (holding.cost_lamports === 0n) continue;
    if (Number(valueNow) / Number(holding.cost_lamports) - 1 < ADD_MIN_GAIN) continue;
    if (price < trade.lastBuyPrice) continue;
    const w = watchFor(mint);
    const stats = windowStats(w, now, price);
    if (stats === null || stats.recentNetSol <= 0) continue;
    const cap = state.maxBuyLamports(mint);
    const want = BigInt(Math.round(Math.min(ADD_BUY_SOL, MAX_STAKE_SOL - spentSol) * 1e9));
    const amount = want < cap ? want : cap;
    if (amount < BigInt(Math.round(MIN_BUY_SOL * 1e9))) continue;
    if (free < amount + tx) continue;
    orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
    free -= amount + tx;
    trade.lastBuySlot = now;
    trade.lastBuyPrice = price;
    trade.adds += 1;
    pendingMints.add(mint);
  }

  // ---- new entries -------------------------------------------------------------------------
  const elapsed = now - firstSlot;
  const paceCount = roundTripped.size + open.size;
  const relaxed = elapsed >= PACE_CHECK_SLOTS && paceCount * 4000 < elapsed;
  const equityOk = startCapital === 0n || equityLamports(state) * 4n >= startCapital * 3n;
  let slotsFree = caps.max_open_positions - state.committedPositionCount();
  // Sells sent above free their slot only once filled, so they do not count here.
  if (equityOk && slotsFree > 0) {
    for (const mint of touched) {
      if (slotsFree <= 0 || orders.length >= caps.max_orders_per_batch) break;
      if (open.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
      const curve = state.curves.get(mint);
      const w = watches.get(mint);
      if (curve === undefined || w === undefined || curve.complete) continue;
      if (w.entries >= MAX_ENTRIES_PER_COIN || now < w.cooldownUntil) continue;
      const created = w.createdSlot ?? curve.created_slot;
      if (created === null || now - created < MIN_AGE_SLOTS) continue;
      const realSol = Number(curve.real_quote_reserves) / 1e9;
      if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      const stats = windowStats(w, now, price);
      if (stats === null || !passesEntry(stats, relaxed)) continue;
      const cap = state.maxBuyLamports(mint);
      const wantSol = relaxed ? PROBE_BUY_SOL : FIRST_BUY_SOL;
      const want = BigInt(Math.round(wantSol * 1e9));
      const amount = want < cap ? want : cap;
      if (amount < BigInt(Math.round(MIN_BUY_SOL * 1e9))) continue;
      if (free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      free -= amount + tx;
      slotsFree -= 1;
      w.entries += 1;
      open.set(mint, {
        firstBuySlot: now,
        lastBuySlot: now,
        lastBuyPrice: price,
        peakPrice: price,
        adds: 0,
        probe: relaxed,
        sellSent: false,
      });
      pendingMints.add(mint);
    }
  }

  return orders;
}

await runBot({ onBatch });
