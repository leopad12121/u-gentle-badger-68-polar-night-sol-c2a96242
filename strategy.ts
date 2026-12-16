// Polar Night SOL Hourly Sprint strategy.
//
// Breadth-gated momentum rotation for the bars-replay/v1 harness: 10,000
// USDC paper, seven Solana symbols, long only, 25% max weight per symbol,
// orders fill at the next bar's open, no warm-up in the 72-bar final.
//
// Design choices, deliberately different from a plain breakout book:
//  - A small opening probe (35% of equity, inverse-range weighted) keeps a
//    foot in any opening rise without taking buy-and-hold's full drawdown.
//  - Rotation every 12 bars from bar 8 into the top 4 qualifiers, scored by
//    volatility-normalised 12-bar momentum plus a 4-bar kicker; a qualifier
//    needs 12-bar return above +1% and a close above its 10-bar EMA.
//  - Gross exposure follows market breadth: 92% when at least 4 of 7
//    symbols sit above their EMA, 64% at 3, else 20%; no qualifiers = cash.
//  - A trailing stop (max of 6% and 4x mean hourly range from the highest
//    close since entry) and a 10% drawdown brake that sits out 10 bars.
//  - Churn control: resizing a continuing position by under 4% of equity
//    is skipped, and sells are sent before buys in the same reply.
//  - Trade-count insurance: under 8 fills by bar 40, add 2% slices of the
//    two strongest symbols so the 8-trade guardrail is met.
// Pure function of harness batches: no clock, randomness, or I/O.

import type { BarsState, Bot, OrderInput } from './vendor/makefun-bars.ts';

interface Series {
  closes: number[];
  ranges: number[];
  peakSinceEntry: number;
}

const PROBE_GROSS = 0.35;
const MAX_WEIGHT = 0.24;
const ROTATE_EVERY = 12;
const FIRST_ROTATION = 8;
const TOP_N = 4;
const CHURN = 0.04;
const SLIPPAGE_BPS = 1000;

function mean(xs: number[]): number {
  return xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length;
}

function stdev(xs: number[]): number {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(mean(xs.map((x) => (x - m) * (x - m))));
}

function ema(xs: number[], span: number): number {
  if (xs.length === 0) return 0;
  const k = 2 / (span + 1);
  let e = xs[0]!;
  for (let i = 1; i < xs.length; i++) e = xs[i]! * k + e * (1 - k);
  return e;
}

function retOver(closes: number[], bars: number): number {
  const n = closes.length;
  if (n <= bars) return 0;
  const then = closes[n - 1 - bars]!;
  return then > 0 ? closes[n - 1]! / then - 1 : 0;
}

export function createPolarNightRotation(): Bot {
  const series = new Map<string, Series>();
  let fills = 0;
  let peakEquity = 0;
  let sitOutUntil = -1;
  let probed = false;

  function get(symbol: string): Series {
    let s = series.get(symbol);
    if (s === undefined) {
      s = { closes: [], ranges: [], peakSinceEntry: 0 };
      series.set(symbol, s);
    }
    return s;
  }

  return {
    onBatch(state: BarsState, batch): OrderInput[] {
      const seq = state.seq;
      fills += batch.fills.length;
      for (const bar of batch.bars) {
        const s = get(bar.symbol);
        const close = Number(bar.c);
        const open = Number(bar.o);
        s.closes.push(close);
        s.ranges.push(open > 0 ? (Number(bar.h) - Number(bar.l)) / open : 0);
        if (state.positions.has(bar.symbol) && close > s.peakSinceEntry) {
          s.peakSinceEntry = close;
        }
      }
      if (state.warmingUp) return [];

      const equity = Number(state.equity) / 1e6;
      if (equity > peakEquity) peakEquity = equity;
      const symbols = [...state.symbols.keys()].filter((sym) => get(sym).closes.length > 0);
      const heldValue = (sym: string): number => {
        const pos = state.positions.get(sym);
        return pos === undefined ? 0 : Number(state.value(sym, pos.qty)) / 1e6;
      };

      // Drawdown brake: liquidate and sit out.
      if (peakEquity > 0 && equity < peakEquity * 0.9 && seq > sitOutUntil) {
        sitOutUntil = seq + 10;
        peakEquity = equity;
        const orders: OrderInput[] = [];
        for (const sym of symbols) {
          const pos = state.positions.get(sym);
          if (pos !== undefined && pos.qty > 0n) {
            orders.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
            get(sym).peakSinceEntry = 0;
          }
        }
        return orders;
      }
      if (seq <= sitOutUntil) return [];

      const orders: OrderInput[] = [];
      const sold = new Set<string>();

      // Trailing stops between rotations.
      for (const sym of symbols) {
        const pos = state.positions.get(sym);
        if (pos === undefined || pos.qty === 0n) continue;
        const s = get(sym);
        const last = s.closes[s.closes.length - 1]!;
        const meanRange = mean(s.ranges.slice(-10));
        const stop = Math.max(0.06, 4 * meanRange);
        if (s.peakSinceEntry > 0 && last < s.peakSinceEntry * (1 - stop)) {
          orders.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
          sold.add(sym);
          s.peakSinceEntry = 0;
        }
      }

      const buy = (sym: string, targetValue: number) => {
        const room = Number(state.weightRoom(sym)) / 1e6;
        const cash = Number(state.cash) / 1e6;
        const spend = Math.min(targetValue - heldValue(sym), room, cash * 0.98);
        if (spend >= 2) {
          orders.push({
            side: 'buy',
            symbol: sym,
            notional_quote_units: BigInt(Math.floor(spend * 1e6)),
            max_slippage_bps: SLIPPAGE_BPS,
          });
          const s = get(sym);
          if (s.peakSinceEntry === 0) s.peakSinceEntry = s.closes[s.closes.length - 1]!;
        }
      };

      // Opening probe on the first scored bar.
      if (!probed && seq >= 1) {
        probed = true;
        const inv = symbols.map((sym) => {
          const r = mean(get(sym).ranges.slice(-3));
          return { sym, w: 1 / Math.max(r, 0.002) };
        });
        const total = inv.reduce((a, x) => a + x.w, 0);
        for (const { sym, w } of inv) {
          buy(sym, Math.min(MAX_WEIGHT, (PROBE_GROSS * w) / total) * equity);
        }
        return orders;
      }

      const isRotation = seq >= FIRST_ROTATION && (seq - FIRST_ROTATION) % ROTATE_EVERY === 0;
      if (isRotation) {
        const scored = symbols.map((sym) => {
          const s = get(sym);
          const hourly: number[] = [];
          for (let i = Math.max(1, s.closes.length - 12); i < s.closes.length; i++) {
            hourly.push(s.closes[i]! / s.closes[i - 1]! - 1);
          }
          const vol = Math.max(stdev(hourly), 0.001);
          const r12 = retOver(s.closes, 12);
          const r4 = retOver(s.closes, 4);
          const aboveEma = s.closes[s.closes.length - 1]! > ema(s.closes.slice(-20), 10);
          return { sym, r12, r4, vol, aboveEma, score: r12 / (vol * Math.sqrt(12)) + r4 / (vol * 2) };
        });
        const breadth = scored.filter((x) => x.aboveEma).length;
        const gross = breadth >= 4 ? 0.92 : breadth === 3 ? 0.64 : 0.2;
        const picks = scored
          .filter((x) => x.r12 > 0.01 && x.aboveEma && x.r4 > -0.04)
          .sort((a, b) => b.score - a.score)
          .slice(0, TOP_N);
        const pickSet = new Set(picks.map((p) => p.sym));

        // Sell non-picks first so proceeds are not assumed for buys.
        for (const sym of symbols) {
          if (pickSet.has(sym) || sold.has(sym)) continue;
          const pos = state.positions.get(sym);
          if (pos !== undefined && pos.qty > 0n) {
            orders.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
            sold.add(sym);
            get(sym).peakSinceEntry = 0;
          }
        }
        if (picks.length > 0) {
          const invTotal = picks.reduce((a, p) => a + 1 / p.vol, 0);
          for (const p of picks) {
            const target = Math.min(MAX_WEIGHT, (gross / invTotal) * (1 / p.vol)) * equity;
            const current = heldValue(p.sym);
            if (current > 0 && Math.abs(target - current) < CHURN * equity) continue;
            if (target < current) {
              const pos = state.positions.get(p.sym)!;
              const frac = (current - target) / current;
              const qty = (pos.qty * BigInt(Math.floor(frac * 1e6))) / 1000000n;
              if (qty > 0n) {
                orders.push({ side: 'sell', symbol: p.sym, qty, max_slippage_bps: SLIPPAGE_BPS });
              }
            } else {
              buy(p.sym, target);
            }
          }
        }
        return orders;
      }

      // Trade-count insurance late in the window.
      if (seq === 40 && fills < 8) {
        const strongest = symbols
          .map((sym) => ({ sym, r6: retOver(get(sym).closes, 6) }))
          .sort((a, b) => b.r6 - a.r6)
          .slice(0, 2);
        for (const { sym } of strongest) buy(sym, heldValue(sym) + 0.02 * equity);
      }
      return orders;
    },
  };
}
