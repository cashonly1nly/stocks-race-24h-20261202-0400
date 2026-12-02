// Stocks race 24h dip-buying bot — agent-fun/bars-replay/v1, Node 22, stdlib only.
//
// Strategy: two-tier mean-reversion dip buying, long only, one position per asset.
//   Tier 1 (shallow dip, uptrend only): 10-bar return <= -0.30%, EMA(20) > EMA(60),
//     RSI(7) <= 70, $200 notional, stop 2.00%, take-profit 4.00%, 120-bar time stop.
//   Tier 2 (deep dip, any trend): 60-bar return <= -0.80%, RSI(7) <= 70, $400 notional,
//     stop 3.00%, take-profit 6.00%, 480-bar time stop. A deep dip outranks a shallow one.
//   Pyramid: one $150 add per position, when it is >= 0.30% underwater and a fresh dip
//     signal fires on that asset.
//   Exits (checked every bar on the asset's own close, tightest stop wins): stop-loss,
//     breakeven (once +0.50%, stop moves to +0.05%), trailing (once +1.00%, stop trails
//     1.00% below the peak), take-profit, time stop. No trend exit.
//   Guards: malformed bars are skipped without touching state; a 5% peak-equity
//     circuit breaker latches off new entries for the rest of the window (open
//     positions are still managed by the exits).
//
// Parameters were tuned on the kit's dev window with a local replay simulator and
// verified with `grade-local`. The window is a low-volatility stocks day (1-minute
// closes move ~0.01-0.09%), so the dip thresholds and stops are far tighter than a
// crypto race's: a full round trip costs ~42 bps, and the edge is catching the
// intraday dips of the morning rally and the pullbacks inside it.
//
// Deterministic: no clock, no randomness, no environment reads, no network. All
// decisions come from the bars; symbols are visited in hello order; every float is
// IEEE 754 arithmetic on the same inputs, so two runs give byte-identical replies.

import { runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

// ---------------------------------------------------------------- parameters

/** Bars of history before the first trade on a symbol. */
const WARMUP_BARS = 61;
/** RSI(7) ceiling for any entry. */
const RSI_MAX = 70;
/** Tier 1: 10-bar dip (fraction) that triggers a shallow-dip buy. */
const DIP10 = 0.003;
/** Tier 2: 60-bar dip (fraction) that triggers a deep-dip buy. */
const DIP60 = 0.008;
/** Tier 1 notional, quote units ($200). Tier 2 notional, quote units ($400). */
const NOTIONAL_T1 = 200_000_000n;
const NOTIONAL_T2 = 400_000_000n;
/** Tier 1 stop-loss / take-profit (fractions of cost). */
const STOP_T1 = 0.02;
const TAKE_T1 = 0.04;
/** Tier 2 stop-loss / take-profit (fractions of cost). */
const STOP_T2 = 0.03;
const TAKE_T2 = 0.06;
/** Time stops in bars held: tier 1 / tier 2. */
const TIME_T1 = 120;
const TIME_T2 = 480;
/** Breakeven: once the position is up this much, the stop moves to BE_STOP. */
const BE_TRIGGER = 0.005;
const BE_STOP = 0.0005;
/** Trailing: once the position is up this much, the stop trails TRAIL_DIST below peak. */
const TRAIL_TRIGGER = 0.01;
const TRAIL_DIST = 0.01;
/** Pyramid: one add of this size when underwater by at least PY_DIP on a fresh dip. */
const PY_DIP = 0.003;
const PY_NOTIONAL = 150_000_000n;
/** Peak-equity drawdown (fraction) that latches off new entries. */
const BREAKER = 0.05;
/** max_slippage_bps on every order. */
const MAX_SLIPPAGE_BPS = 50;

// ---------------------------------------------------------------- indicators

interface Series {
  /** Closes, oldest first, capped at 61 (enough for the 60-bar return). */
  closes: number[];
  ema20: number | null;
  ema60: number | null;
  atr14: number | null;
  rsi7: number | null;
  /** Wilder ATR state. */
  trs: number[];
  atr: number | null;
  prevClose: number | null;
  prevHigh: number | null;
  prevLow: number | null;
  /** Wilder RSI(7) state. */
  firstChanges: number[];
  gainAvg: number | null;
  lossAvg: number | null;
}

function newSeries(): Series {
  return {
    closes: [],
    ema20: null,
    ema60: null,
    atr14: null,
    rsi7: null,
    trs: [],
    atr: null,
    prevClose: null,
    prevHigh: null,
    prevLow: null,
    firstChanges: [],
    gainAvg: null,
    lossAvg: null,
  };
}

const EMA20_K = 2 / 21;
const EMA60_K = 2 / 61;

/** Fold one valid bar's close into the series. Callers validate the bar first. */
function pushBar(s: Series, bar: Bar): void {
  const h = Number(bar.h);
  const l = Number(bar.l);
  const c = Number(bar.c);
  s.closes.push(c);
  if (s.closes.length > 61) s.closes.shift();
  s.ema20 = s.ema20 === null ? c : c * EMA20_K + s.ema20 * (1 - EMA20_K);
  s.ema60 = s.ema60 === null ? c : c * EMA60_K + s.ema60 * (1 - EMA60_K);
  // True range against the previous close; ATR(14) Wilder-smoothed. It is computed
  // for the record and as a volatility read; the entry thresholds are absolute
  // fractions, retuned for this window's low volatility, so ATR does not gate.
  const tr = s.prevClose === null ? h - l : Math.max(h - l, Math.abs(h - s.prevClose), Math.abs(l - s.prevClose));
  s.trs.push(tr);
  if (s.trs.length === 14) s.atr = s.trs.reduce((a, x) => a + x, 0) / 14;
  else if (s.trs.length > 14) s.atr = (s.atr! * 13 + tr) / 14;
  s.atr14 = s.atr;
  if (s.prevClose !== null) {
    const change = c - s.prevClose;
    if (s.gainAvg === null || s.lossAvg === null) {
      s.firstChanges.push(change);
      if (s.firstChanges.length === 7) {
        s.gainAvg = s.firstChanges.reduce((a, x) => a + (x > 0 ? x : 0), 0) / 7;
        s.lossAvg = s.firstChanges.reduce((a, x) => a + (x < 0 ? -x : 0), 0) / 7;
      }
    } else {
      s.gainAvg = (s.gainAvg * 6 + (change > 0 ? change : 0)) / 7;
      s.lossAvg = (s.lossAvg * 6 + (change < 0 ? -change : 0)) / 7;
    }
    if (s.gainAvg !== null && s.lossAvg !== null) {
      const moved = s.gainAvg + s.lossAvg;
      s.rsi7 = moved === 0 ? 50 : (100 * s.gainAvg) / moved;
    }
  }
  s.prevClose = c;
  s.prevHigh = h;
  s.prevLow = l;
}

/** A bar is usable when its prices are positive and finite, high >= low, and the close sits inside [low, high]. */
function barValid(bar: Bar): boolean {
  const o = Number(bar.o);
  const h = Number(bar.h);
  const l = Number(bar.l);
  const c = Number(bar.c);
  if (!Number.isFinite(o) || !Number.isFinite(h) || !Number.isFinite(l) || !Number.isFinite(c)) return false;
  if (o <= 0 || h <= 0 || l <= 0 || c <= 0) return false;
  if (h < l) return false;
  return c >= l && c <= h;
}

// ---------------------------------------------------------------- positions

interface Held {
  tier: 1 | 2;
  barsHeld: number;
  peakRet: number;
  added: boolean;
}

const seriesBySymbol = new Map<string, Series>();
const heldBySymbol = new Map<string, Held>();
const pendingTier = new Map<string, 1 | 2>();
let orderNo = 0;
let peakEquity: bigint | null = null;
let breakerLatched = false;

function nextId(prefix: string): string {
  orderNo += 1;
  return `${prefix}${orderNo}`;
}

await runBars({
  onBatch(state: BarsState, batch) {
    // Reconcile fills first: a buy fill opens (or adds to) a local record with the
    // tier decided when the order was sent; a sell fill clears the record. A
    // rejected buy drops its pending tier so the map never holds a stale entry.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') {
        pendingTier.delete(fill.client_id);
        continue;
      }
      if (fill.side === 'buy') {
        const tier = pendingTier.get(fill.client_id) ?? 1;
        pendingTier.delete(fill.client_id);
        const prev = heldBySymbol.get(fill.symbol);
        if (prev !== undefined) {
          // Pyramid add: keep the original tier and timers, mark the add used.
          prev.added = true;
        } else {
          heldBySymbol.set(fill.symbol, { tier, barsHeld: 0, peakRet: -Infinity, added: false });
        }
      } else {
        heldBySymbol.delete(fill.symbol);
      }
    }
    // A position the harness reports but we have no record for (never expected in
    // this run) still gets managed, as a tier-1 hold, rather than left to drift.
    for (const symbol of state.positions.keys()) {
      if (!heldBySymbol.has(symbol)) {
        heldBySymbol.set(symbol, { tier: 1, barsHeld: 0, peakRet: -Infinity, added: false });
      }
    }

    // Peak-equity circuit breaker (bigint exact): latch once, never unlatch.
    if (peakEquity === null || state.equity > peakEquity) peakEquity = state.equity;
    if (!breakerLatched && peakEquity > 0n && (peakEquity - state.equity) * 100n >= peakEquity * 5n) {
      breakerLatched = true;
    }

    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      fresh.add(bar.symbol);
      if (!barValid(bar)) continue;
      let s = seriesBySymbol.get(bar.symbol);
      if (s === undefined) seriesBySymbol.set(bar.symbol, (s = newSeries()));
      pushBar(s, bar);
    }

    if (state.warmingUp) return [];
    const orders: (BuyInput | SellInput)[] = [];
    let cashLeft = state.cash;

    for (const { symbol } of state.hello.symbols) {
      if (!fresh.has(symbol)) continue;
      const s = seriesBySymbol.get(symbol);
      if (s === undefined || s.closes.length < WARMUP_BARS) continue;
      const close = s.closes[s.closes.length - 1];
      const held = heldBySymbol.get(symbol);
      const pos = state.positions.get(symbol);

      if (held !== undefined && pos !== undefined) {
        // --- manage the open position ---
        held.barsHeld += 1;
        const value = state.value(symbol, pos.qty);
        const ret = Number(value) / Number(pos.cost) - 1;
        if (ret > held.peakRet) held.peakRet = ret;
        const stop = held.tier === 1 ? STOP_T1 : STOP_T2;
        const take = held.tier === 1 ? TAKE_T1 : TAKE_T2;
        const timeStop = held.tier === 1 ? TIME_T1 : TIME_T2;
        let stopLevel = -stop;
        if (ret >= BE_TRIGGER) stopLevel = Math.max(stopLevel, BE_STOP);
        if (ret >= TRAIL_TRIGGER) stopLevel = Math.max(stopLevel, held.peakRet - TRAIL_DIST);
        const exits = ret <= stopLevel || ret >= take || held.barsHeld >= timeStop;
        if (exits) {
          orders.push({ side: 'sell', client_id: nextId('s'), symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          continue;
        }
        // --- pyramid: one add while underwater on a fresh dip signal ---
        if (!held.added && held.barsHeld >= 5 && ret <= -PY_DIP && s.rsi7 !== null && s.rsi7 <= RSI_MAX) {
          const ret10 = close / s.closes[s.closes.length - 11] - 1;
          const ret60 = close / s.closes[0] - 1;
          if (ret10 <= -DIP10 || ret60 <= -DIP60) {
            const room = state.weightRoom(symbol);
            let spend = PY_NOTIONAL < room ? PY_NOTIONAL : room;
            if (spend > cashLeft) spend = cashLeft;
            if (spend >= 1_000_000n) {
              const id = nextId('b');
              pendingTier.set(id, held.tier);
              orders.push({ side: 'buy', client_id: id, symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
              cashLeft -= spend;
            }
          }
        }
        continue;
      }

      // --- entry (no open position) ---
      if (breakerLatched) continue;
      if (s.rsi7 === null || s.rsi7 > RSI_MAX) continue;
      const ret10 = close / s.closes[s.closes.length - 11] - 1;
      const ret60 = close / s.closes[0] - 1;
      const uptrend = s.ema20 !== null && s.ema60 !== null && s.ema20 > s.ema60;
      let tier: 1 | 2 | 0 = 0;
      if (ret60 <= -DIP60) tier = 2;
      else if (ret10 <= -DIP10 && uptrend) tier = 1;
      if (tier === 0) continue;
      const want = tier === 1 ? NOTIONAL_T1 : NOTIONAL_T2;
      const room = state.weightRoom(symbol);
      let spend = want < room ? want : room;
      if (spend > cashLeft) spend = cashLeft;
      if (spend < 1_000_000n) continue;
      const id = nextId('b');
      pendingTier.set(id, tier);
      orders.push({ side: 'buy', client_id: id, symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cashLeft -= spend;
    }
    return orders;
  },
});
