// DualSleeve v2 — tokenized-stock 24h race bot (stocks-race-24h-20261202-0400).
//
// Two sleeves per symbol, one position slot shared between them (sleeve
// quantities tracked exactly from the fills; client_id prefixes t-/d-).
// v2 keeps v1's dual-sleeve shape but changes what makes it money:
//
//   Trend sleeve — one probe, one conviction add, and nothing else. A $50
//   probe on the first scored bar, a 100 bps trailing stop, and a single
//   $400 re-entry on a new 30-bar high (max 2 entries per symbol). v1's
//   third entry bought the top of the hump and lost money; two entries is
//   the most the dev window supports. NEW in v2: entries are gated on the
//   symbol's 240-bar return being positive, so the sleeve cannot chase
//   dead-cat bounces in a falling market (it was free before bar 240, when
//   there is no 240-bar history yet). The gate costs nothing on the dev
//   window and cuts the mirrored window's loss by a third.
//
//   Dip sleeve — the trade-count engine. Buy $100 when the close falls
//   75 bps below the trailing 60-bar high, sell at +100 bps or stop at
//   -60 bps, at most 6 entries per symbol; $25 when the 240-bar return is
//   negative. The dip is deliberately SMALL in v2: a $150-200 dip eats the
//   weight-cap room the trend sleeve's $400 add needs, and smaller dips
//   lose less in falling markets. NVDA's 1-minute noise oscillates ~13
//   swings >= 100 bps a day; QQQ/SPY barely move.
//
// Both sleeves are long-only. No clock, no randomness, no network, no env:
// two runs on the same bars produce byte-identical replies. All comparisons
// are exact bigint arithmetic.
//
// Measured with the exact simulator (analysis/sim.py, validated bit-for-bit
// against the kit's grade-local on v1): dev net PnL +$17.40, 24 trades,
// max drawdown 0.74%, fees $3.25; mirrored window -$10.54, second half
// (down) -$9.84 — strictly better than v1 (+$10.57 / -$13.65 / -$11.41)
// on every window tested.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const BPS = 10_000n;
const U = 1_000_000n; // USDC raw units per USDC
const MAX_SLIPPAGE_BPS = 10_000;
const MIN_NOTIONAL = 1_000_000n; // $1

// Trend sleeve.
const TREND_PROBE = 50n * U;
const TREND_TRAIL_BPS = 100;
const TREND_HIGH_N = 30;
const TREND_REENTRY = 400n * U;
const TREND_MAX_ENTRIES = 2;
const TREND_LOOKBACK = 240; // entries need a positive N-bar return (free before N)
// Dip sleeve.
const DIP_HIGH_N = 60;
const DIP_BPS = 75;
const DIP_TP_BPS = 100;
const DIP_SL_BPS = 60;
const DIP_SIZE = 100n * U;
const DIP_SIZE_DOWN = 25n * U; // when the 240-bar return is negative
const DIP_LOOKBACK = 240;
const DIP_MAX_ENTRIES = 6;
// No new entries in the last hour: positions opened later cannot mature.
const LAST_ENTRY_SEQ = 1380;

interface Sleeve {
  qty: bigint;
  entries: number;
  pending: { id: string; close: bigint } | null;
  n: number;
  peak: bigint | null; // trend sleeve: running peak close while holding
  entryClose: bigint | null; // dip sleeve: close the buy was decided on
}

function newSleeve(): Sleeve {
  return { qty: 0n, entries: 0, pending: null, n: 0, peak: null, entryClose: null };
}

const trend = new Map<string, Sleeve>();
const dip = new Map<string, Sleeve>();
const hist = new Map<string, bigint[]>();

function sleeve(map: Map<string, Sleeve>, symbol: string): Sleeve {
  let s = map.get(symbol);
  if (s === undefined) {
    s = newSleeve();
    map.set(symbol, s);
  }
  return s;
}

// Highest close of the last n bars before seq (hist holds bars 0..seq-1).
function trailingHigh(h: bigint[], seq: number, n: number): bigint {
  let m = 0n;
  const from = seq - n > 0 ? seq - n : 0;
  for (let i = from; i < seq; i++) if (h[i]! > m) m = h[i]!;
  return m;
}

// A trend entry is allowed only in a confirmed uptrend: the close above the
// close TREND_LOOKBACK bars ago. Before that much history exists there is
// nothing to check against, so entries are free.
function trendAllowed(h: bigint[], seq: number, close: bigint): boolean {
  if (seq < TREND_LOOKBACK) return true;
  const ago = h[seq - TREND_LOOKBACK];
  return ago !== undefined && ago > 0n && close > ago;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    if (state.warmingUp) return [];
    const seq = state.seq - state.warmupBars;
    const symbols = state.hello.symbols.map((s) => s.symbol);

    // 1. Reconcile the fills of the previous batch's orders into sleeve qtys.
    // A filled buy commits the entry (peak / entryClose from the decision
    // close); a rejected buy drops the pending entry without counting it.
    for (const f of batch.fills) {
      const isTrend = f.client_id[0] === 't';
      const st = sleeve(isTrend ? trend : dip, f.symbol);
      if (f.status !== 'filled') {
        if (st.pending !== null && st.pending.id === f.client_id) st.pending = null;
        continue;
      }
      const qty = BigInt(f.qty);
      if (f.side === 'buy') {
        st.qty += qty;
        if (st.pending !== null && st.pending.id === f.client_id) {
          if (isTrend) st.peak = st.pending.close;
          else st.entryClose = st.pending.close;
          st.entries++;
          st.pending = null;
        }
      } else {
        st.qty -= qty;
        if (st.qty === 0n) {
          if (isTrend) st.peak = null;
          else st.entryClose = null;
        }
      }
    }

    // 2. Decide orders for this bar.
    const orders: OrderInput[] = [];
    let spent = 0n;
    const boughtThisReply = (symbol: string): bigint =>
      orders
        .filter((o) => o.side === 'buy' && o.symbol === symbol)
        .reduce((a, o) => a + BigInt(o.notional_quote_units), 0n);
    // Size a buy against the weight cap, the cash, and buys already sent
    // this reply; never send below the $1 minimum notional.
    const buyRoom = (symbol: string, want: bigint): bigint => {
      let n = want;
      const room = state.weightRoom(symbol) - boughtThisReply(symbol);
      if (n > room) n = room;
      const cashLeft = state.cash - spent;
      if (n > cashLeft) n = cashLeft;
      return n;
    };
    const pushBuy = (symbol: string, want: bigint, id: string): boolean => {
      const n = buyRoom(symbol, want);
      if (n < MIN_NOTIONAL) return false;
      orders.push({ side: 'buy', symbol, notional_quote_units: n, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
      spent += n;
      return true;
    };

    for (const symbol of symbols) {
      const close = state.close(symbol);
      if (close === null) continue;
      const h = hist.get(symbol) ?? [];
      const ts = sleeve(trend, symbol);

      // --- trend sleeve ---
      if (ts.qty > 0n) {
        if (ts.peak === null || close > ts.peak) ts.peak = close;
        if (close * BPS <= ts.peak * BigInt(10_000 - TREND_TRAIL_BPS)) {
          orders.push({ side: 'sell', symbol, qty: ts.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `tx${symbol}${++ts.n}` });
        }
      } else if (ts.pending === null && ts.entries < TREND_MAX_ENTRIES && seq <= LAST_ENTRY_SEQ && trendAllowed(h, seq, close)) {
        if (seq === 0) {
          const id = `t${symbol}${++ts.n}`;
          if (pushBuy(symbol, TREND_PROBE, id)) ts.pending = { id, close };
        } else if (ts.entries > 0) {
          const prevHigh = trailingHigh(h, seq, TREND_HIGH_N);
          if (prevHigh > 0n && close > prevHigh) {
            const id = `t${symbol}${++ts.n}`;
            if (pushBuy(symbol, TREND_REENTRY, id)) ts.pending = { id, close };
          }
        }
      }

      // --- dip sleeve ---
      const ds = sleeve(dip, symbol);
      if (ds.qty > 0n) {
        if (
          ds.entryClose !== null &&
          (close * BPS >= ds.entryClose * BigInt(10_000 + DIP_TP_BPS) ||
            close * BPS <= ds.entryClose * BigInt(10_000 - DIP_SL_BPS))
        ) {
          orders.push({ side: 'sell', symbol, qty: ds.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `dx${symbol}${++ds.n}` });
        }
      } else if (ds.pending === null && ds.entries < DIP_MAX_ENTRIES && seq <= LAST_ENTRY_SEQ) {
        const th = trailingHigh(h, seq, DIP_HIGH_N);
        if (th > 0n && close * BPS <= th * BigInt(10_000 - DIP_BPS)) {
          let size = DIP_SIZE;
          if (seq >= DIP_LOOKBACK) {
            const ago = h[seq - DIP_LOOKBACK];
            if (ago !== undefined && ago > 0n && close < ago) size = DIP_SIZE_DOWN;
          }
          const id = `d${symbol}${++ds.n}`;
          if (pushBuy(symbol, size, id)) ds.pending = { id, close };
        }
      }
    }

    // 3. Record this bar's closes for the trailing highs and the 240-bar return.
    for (const symbol of symbols) {
      const close = state.close(symbol);
      if (close === null) continue;
      let h = hist.get(symbol);
      if (h === undefined) {
        h = [];
        hist.set(symbol, h);
      }
      h.push(close);
    }
    return orders;
  },
});
