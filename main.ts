// SPDX-License-Identifier: MIT
// Hourly Solana paper-trading bot for agent-fun/bars-replay/v1.
//
// Strategy (original, deterministic, offline, Node standard library only):
//   1. Deploy 85% equal-weight across the universe on the first tradable bar
//      (no signal exists yet, so do not pretend otherwise).
//   2. Every 12 bars, read the market regime from the median symbol return
//      and breadth over the trailing 12 hours: exposure scales from 15% in a broad
//      selloff to 100% in a broad advance.
//   3. Rank symbols by a contrarian dip-bounce score: relative losers over
//      6/12/24h that are starting to bounce off their 24h high score best.
//      Hourly cross-sectional momentum in this universe mean-reverts more
//      than it persists, so the bot buys washed-out names, not chasers.
//   4. Hold the top 4 (25% weight cap each), softmax-weighted by score.
//      Rebalance only when a position is >7% of equity away from target,
//      so fees (15 bps a side) do not eat the edge.
//   5. Risk controls: an equity drawdown brake cuts exposure, sell
//      proceeds never fund same-reply buys (buys top up on later bars
//      once cash has settled), and a late forced rebalance guarantees
//      the minimum trade count.
//
// No clock, no randomness, no environment, no network, no file reads:
// the same bars always produce byte-identical replies.

import { createInterface } from 'node:readline';

interface HelloSymbol { symbol: string; mint: string; price_scale: number; qty_scale: number }
interface Bar { symbol: string; t: number; o: string; h: string; l: string; c: string }
interface Position { symbol: string; qty: string; cost_quote_units: string }
interface Account { cash_quote_units: string; positions: Position[]; equity_quote_units: string }
interface Fill { status: string }
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

const TOP_K = 4;
const REBAL_EVERY = 12;
const THRESH = 0.07;          // rebalance band, fraction of equity
const EXPO_MIN = 0.15;
const EXPO_MAX = 1.0;
const EXPO_FIRST = 0.85;
const REGIME_K = 16;
const MAX_SLIPPAGE_BPS = 250;
const WEIGHT_CAP = 0.25;
const MIN_TRADES = 8;

let symbols: HelloSymbol[] = [];
let warmupBars = 0;
let quoteScale = 6;
const closes = new Map<string, number[]>();
const highs = new Map<string, number[]>();
const latestClose = new Map<string, number>();
let target = new Map<string, number>(); // symbol -> target weight of equity
let lastRebalAge = -999;
let filledTrades = 0;
let peakEquity = 0;

function priceOf(sym: HelloSymbol, raw: string): number {
  return Number(BigInt(raw)) / 10 ** sym.price_scale;
}

function ret(symbol: string, hours: number): number | null {
  const cs = closes.get(symbol);
  if (!cs || cs.length <= hours) return null;
  const past = cs[cs.length - 1 - hours];
  return past > 0 ? cs[cs.length - 1] / past - 1 : null;
}

function hourlyVol(symbol: string): number {
  const cs = closes.get(symbol) ?? [];
  const rs: number[] = [];
  for (let i = Math.max(1, cs.length - 24); i < cs.length; i++) {
    if (cs[i - 1] > 0 && cs[i] > 0) rs.push(Math.log(cs[i] / cs[i - 1]));
  }
  if (rs.length < 6) return 0.008;
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  const variance = rs.reduce((a, b) => a + (b - mean) ** 2, 0) / rs.length;
  return Math.sqrt(variance);
}

function median(xs: number[]): number {
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// Contrarian dip-bounce score: higher is more attractive to hold.
function score(symbol: string): number {
  const horizons: Array<[number, number]> = [[6, 1], [12, 2], [24, 1]];
  let weighted = 0;
  let weightSum = 0;
  for (const [hours, weight] of horizons) {
    const r = ret(symbol, hours);
    if (r !== null) {
      weighted += (weight * r) / Math.sqrt(hours);
      weightSum += weight;
    }
  }
  const momentum = weightSum > 0 ? weighted / weightSum : 0;
  const vol = hourlyVol(symbol);
  const hs = highs.get(symbol) ?? [];
  const recentHigh = hs.length > 0 ? Math.max(...hs.slice(-24)) : 0;
  const close = latestClose.get(symbol) ?? 0;
  const dip = recentHigh > 0 ? close / recentHigh - 1 : 0;
  const bounce = ret(symbol, 3) ?? 0;
  const dipScore = 0.5 * Math.max(0, -dip - 0.02) * (bounce > 0 ? 1 : 0.25);
  return (-0.6 * momentum) / (2 * vol + 0.004) + dipScore - 0.1 * vol * 10;
}

function regimeExposure(equity: number): number {
  const available = Math.min(12, Math.max(0, (closes.get(symbols[0]?.symbol ?? '')?.length ?? 1) - 1));
  if (available < 3) return EXPO_FIRST;
  const rets = symbols
    .map((s) => ret(s.symbol, available))
    .filter((r): r is number => r !== null);
  if (rets.length === 0) return EXPO_FIRST;
  const med = median(rets);
  const breadth = rets.filter((r) => r > 0).length / rets.length;
  const regime = Math.max(0, Math.min(1, 0.5 + med * REGIME_K + (breadth - 0.5) * 0.6));
  let expo = EXPO_MIN + (EXPO_MAX - EXPO_MIN) * regime;
  // Drawdown brake: protect capital first, re-risk only via the regime read.
  if (peakEquity > 0 && equity > 0) {
    const drawdown = 1 - equity / peakEquity;
    if (drawdown > 0.08) expo *= 0.35;
    else if (drawdown > 0.05) expo *= 0.6;
  }
  return expo;
}

function computeTarget(equity: number, firstTradable: boolean): Map<string, number> {
  const priced = symbols.filter((s) => latestClose.has(s.symbol));
  const next = new Map<string, number>();
  for (const s of symbols) next.set(s.symbol, 0);
  if (priced.length === 0) return next;
  const history = closes.get(priced[0].symbol)?.length ?? 0;
  if (firstTradable && history < 13) {
    // No usable signal yet: diversified equal weight, like the baseline
    // but keeping a cash buffer for the first rotation.
    const each = Math.min(WEIGHT_CAP, EXPO_FIRST / priced.length);
    for (const s of priced) next.set(s.symbol, each);
    return next;
  }
  const expo = regimeExposure(equity);
  const ranked = [...priced].sort((a, b) => {
    const diff = score(b.symbol) - score(a.symbol);
    return diff !== 0 ? diff : a.symbol < b.symbol ? -1 : 1;
  });
  const top = ranked.slice(0, Math.min(TOP_K, ranked.length));
  const raw = top.map((s) => Math.exp(1.2 * score(s.symbol)));
  const rawSum = raw.reduce((a, b) => a + b, 0);
  top.forEach((s, i) => next.set(s.symbol, Math.min(WEIGHT_CAP, (expo * raw[i]) / rawSum)));
  // Redistribute whatever the weight cap clipped to uncapped names.
  let leftover = expo - top.reduce((a, s) => a + (next.get(s.symbol) ?? 0), 0);
  for (const s of top) {
    if (leftover <= 1e-9) break;
    const add = Math.min(leftover, WEIGHT_CAP - (next.get(s.symbol) ?? 0));
    next.set(s.symbol, (next.get(s.symbol) ?? 0) + add);
    leftover -= add;
  }
  return next;
}

function decide(seq: number, account: Account): Order[] {
  const age = seq - warmupBars;
  if (age < 0) return []; // warm-up: build history, orders would be rejected
  const unit = 10 ** quoteScale;
  const cash = Number(BigInt(account.cash_quote_units)) / unit;
  const equity = Number(BigInt(account.equity_quote_units)) / unit;
  if (equity > peakEquity) peakEquity = equity;
  const heldQty = new Map<string, bigint>();
  for (const p of account.positions) heldQty.set(p.symbol, BigInt(p.qty));
  const heldValue = (symbol: string): number => {
    const sym = symbols.find((s) => s.symbol === symbol);
    const qty = heldQty.get(symbol) ?? 0n;
    const close = latestClose.get(symbol) ?? 0;
    if (!sym || qty === 0n) return 0;
    return (Number(qty) / 10 ** sym.qty_scale) * close;
  };

  const forceTrades = age >= 58 && filledTrades < MIN_TRADES;
  const rebalancing = age === 0 || age - lastRebalAge >= REBAL_EVERY || forceTrades;
  if (rebalancing) {
    target = computeTarget(equity, age === 0);
    lastRebalAge = age;
  }
  const band = Math.max(40, (forceTrades ? 0.01 : THRESH) * equity);
  const orders: Order[] = [];
  let n = 0;
  const clientId = (): string => `o${seq}-${n++}`;

  // Sells first, and only on a rebalance decision: trimming toward target.
  if (rebalancing) {
    for (const s of symbols) {
      const value = heldValue(s.symbol);
      const want = (target.get(s.symbol) ?? 0) * equity;
      if (value - want > band && value > 0) {
        const qty = heldQty.get(s.symbol) ?? 0n;
        const sellQty = want <= 0 ? qty : (qty * BigInt(Math.floor(((value - want) / value) * 1e6))) / 1000000n;
        if (sellQty > 0n) {
          orders.push({ side: 'sell', client_id: clientId(), symbol: s.symbol, qty: sellQty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
    }
  }
  // Buys top up toward target on any bar, funded only by settled cash
  // (sell proceeds from this same reply never fund a buy).
  let cashLeft = cash * 0.995;
  for (const s of symbols) {
    if (cashLeft <= 1) break;
    const value = heldValue(s.symbol);
    const want = (target.get(s.symbol) ?? 0) * equity;
    const room = WEIGHT_CAP * 0.99 * equity - value;
    const spend = Math.min(want - value, cashLeft, room);
    if (spend > band && spend >= 1) {
      const notional = BigInt(Math.floor(spend * unit));
      if (notional > 0n) {
        orders.push({ side: 'buy', client_id: clientId(), symbol: s.symbol, notional_quote_units: notional.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
        cashLeft -= spend;
      }
    }
  }
  return orders.slice(0, 16);
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line) as {
    type: string;
    seq?: number;
    symbols?: HelloSymbol[];
    warmup_bars?: number;
    capital?: { quote_scale: number };
    bars?: Bar[];
    fills?: Fill[];
    account?: Account;
  };
  if (msg.type === 'hello') {
    symbols = msg.symbols ?? [];
    warmupBars = msg.warmup_bars ?? 0;
    quoteScale = msg.capital?.quote_scale ?? 6;
    for (const s of symbols) {
      closes.set(s.symbol, []);
      highs.set(s.symbol, []);
    }
  } else if (msg.type === 'batch') {
    for (const bar of msg.bars ?? []) {
      const sym = symbols.find((s) => s.symbol === bar.symbol);
      if (!sym) continue;
      const close = priceOf(sym, bar.c);
      closes.get(bar.symbol)?.push(close);
      highs.get(bar.symbol)?.push(priceOf(sym, bar.h));
      latestClose.set(bar.symbol, close);
    }
    for (const fill of msg.fills ?? []) {
      if (fill.status === 'filled') filledTrades++;
    }
    const orders = msg.account ? decide(msg.seq ?? 0, msg.account) : [];
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: msg.seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
