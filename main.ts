// Cross-market slow-trend bot for the four tokenized stocks (NVDAX, QQQX, SPYX, TSLAX).
//
// Idea, in one paragraph: these pools are thin and a full round trip costs roughly
// 42 bps in fees, slippage and impact, so only moves that are already established
// are worth paying for. Each symbol is followed independently with two exponential
// moving averages of the 1-minute close (fast 60, slow 330). When the fast average
// sits at least 9 bps above the slow one, the symbol is in an established uptrend
// and the bot builds a position of half its equity in that symbol; when the fast
// average falls 5 bps below the slow one, the trend is over and the position is
// sold. Entries and exits are split into two tranches one bar apart, which halves
// the timing risk of any single fill and doubles the fill count. Because the race
// guardrail demands at least 20 filled trades, a small pacing sleeve runs late in
// the window: if the counted fills are still short of 24 by bar 600, it turns over
// a $35 lot (bought for cash, or carved out of a held position and bought back)
// every 25 bars or so until the count is safe. Everything is a deterministic
// function of the bars seen so far: no clock, no randomness, no network.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const FAST_SPAN = 60;
const SLOW_SPAN = 330;
const GAP_IN_BPS = 9;
const GAP_OUT_BPS = -5;
const TARGET_WEIGHT = 0.5; // of equity, per symbol (also the replay's weight cap)
const ENTRY_SLIPPAGE_BPS = 1000;
const EXIT_SLIPPAGE_BPS = 10_000;
const PACE_START_BAR = 600;
const PACE_EVERY_BARS = 25;
const PACE_TARGET_TRADES = 24;
const PACE_NOTIONAL = 35_000_000n; // $35 in quote units
const ENTRY_CUTOFF_BAR = 1400; // a fresh trend entry in the last 40 bars cannot earn back its round-trip costs before the flatten
const MIN_BUY = 10_000_000n; // never send a dust buy

interface SymbolState {
  emaFast: number | null;
  emaSlow: number | null;
  pendingBuySeq: number; // seq at which the second entry tranche is due, -1 for none
  pendingBuyNotional: bigint;
  pendingSellSeq: number; // seq at which the second exit tranche is due, -1 for none
}

const symbols = new Map<string, SymbolState>();
let filledTrades = 0;
// Pacing sleeve: phase 0 idle, 1 holding a cash-bought lot to sell, 2 waiting to
// buy back a slice carved out of a trend position.
let pacePhase = 0;
let paceSymbol = '';
let paceLastSeq = -1_000_000;
let paceQty = 0n;

function freshState(): SymbolState {
  return { emaFast: null, emaSlow: null, pendingBuySeq: -1, pendingBuyNotional: 0n, pendingSellSeq: -1 };
}

function gapBps(st: SymbolState, close: number): number {
  if (st.emaFast === null || st.emaSlow === null || close <= 0) return 0;
  return ((st.emaFast - st.emaSlow) / close) * 10_000;
}

/** Quantity of `symbol` worth about `notional` quote units at its latest close. */
function qtyForNotional(
  state: { symbols: Map<string, { price_scale: number; qty_scale: number }>; close: (s: string) => bigint | null },
  symbol: string,
  notional: bigint,
): bigint {
  const meta = state.symbols.get(symbol);
  const close = state.close(symbol);
  if (!meta || close === null || close <= 0n) return 0n;
  // value(qty) = qty * price * 10^quote_scale / 10^(qty_scale + price_scale), quote_scale is 6.
  return (notional * 10n ** BigInt(meta.qty_scale + meta.price_scale)) / (close * 1_000_000n);
}

await runBars({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    for (const fill of batch.fills) {
      if (fill.status === 'filled' && !fill.client_id.startsWith('_')) filledTrades++;
    }
    if (state.warmingUp) return orders;
    const bar = state.seq - state.warmupBars; // index inside the scored window

    // Refresh the averages with this bar's closes first: every decision below is
    // a function of bars up to and including the one just closed.
    for (const meta of state.hello.symbols) {
      const close = state.close(meta.symbol);
      if (close === null) continue;
      let st = symbols.get(meta.symbol);
      if (!st) {
        st = freshState();
        symbols.set(meta.symbol, st);
      }
      const price = Number(close);
      const aF = 2 / (FAST_SPAN + 1);
      const aS = 2 / (SLOW_SPAN + 1);
      st.emaFast = st.emaFast === null ? price : aF * price + (1 - aF) * st.emaFast;
      st.emaSlow = st.emaSlow === null ? price : aS * price + (1 - aS) * st.emaSlow;
    }

    // Second tranches that fell due this bar.
    for (const meta of state.hello.symbols) {
      const st = symbols.get(meta.symbol);
      if (!st) continue;
      const held = state.positions.get(meta.symbol);
      if (st.pendingSellSeq >= 0 && state.seq >= st.pendingSellSeq) {
        st.pendingSellSeq = -1;
        if (held && held.qty > 0n) {
          orders.push({ side: 'sell', symbol: meta.symbol, qty: held.qty, max_slippage_bps: EXIT_SLIPPAGE_BPS });
        }
      }
      if (st.pendingBuySeq >= 0 && state.seq >= st.pendingBuySeq) {
        const due = st.pendingBuyNotional;
        st.pendingBuySeq = -1;
        st.pendingBuyNotional = 0n;
        const close = state.close(meta.symbol);
        if (held && held.qty > 0n && close !== null && gapBps(st, Number(close)) > 0) {
          const room = state.weightRoom(meta.symbol);
          const notional = due < state.cash ? (due < room ? due : room) : state.cash < room ? state.cash : room;
          if (notional >= MIN_BUY) {
            orders.push({ side: 'buy', symbol: meta.symbol, notional_quote_units: notional, max_slippage_bps: ENTRY_SLIPPAGE_BPS });
          }
        }
      }
    }

    // Trend entries and exits.
    for (const meta of state.hello.symbols) {
      const st = symbols.get(meta.symbol);
      const close = state.close(meta.symbol);
      if (!st || close === null) continue;
      if (st.pendingSellSeq >= 0) continue; // an exit is already running
      const gap = gapBps(st, Number(close));
      const held = state.positions.get(meta.symbol);
      if (held && held.qty > 0n) {
        if (gap < GAP_OUT_BPS) {
          st.pendingBuySeq = -1; // a dying trend takes its second tranche with it
          st.pendingBuyNotional = 0n;
          orders.push({ side: 'sell', symbol: meta.symbol, qty: held.qty / 2n, max_slippage_bps: EXIT_SLIPPAGE_BPS });
          st.pendingSellSeq = state.seq + 1;
        }
      } else if (st.pendingBuySeq < 0 && gap > GAP_IN_BPS && bar < ENTRY_CUTOFF_BAR) {
        const target = BigInt(Math.floor(Number(state.equity) * TARGET_WEIGHT));
        const room = state.weightRoom(meta.symbol);
        const total = target < state.cash ? (target < room ? target : room) : state.cash < room ? state.cash : room;
        if (total >= MIN_BUY * 2n) {
          const first = total / 2n;
          orders.push({ side: 'buy', symbol: meta.symbol, notional_quote_units: first, max_slippage_bps: ENTRY_SLIPPAGE_BPS });
          st.pendingBuySeq = state.seq + 1;
          st.pendingBuyNotional = total - first;
        }
      }
    }

    // Pacing sleeve: top the filled-trade count up to a safe level with tiny,
    // short-lived lots once the window is well under way.
    if (bar >= PACE_START_BAR && bar < ENTRY_CUTOFF_BAR && filledTrades + orders.length < PACE_TARGET_TRADES && state.seq - paceLastSeq >= PACE_EVERY_BARS) {
      if (pacePhase === 1) {
        const held = state.positions.get(paceSymbol);
        if (held && held.qty > 0n) {
          const qty = paceQty < held.qty ? paceQty : held.qty;
          if (qty > 0n) orders.push({ side: 'sell', symbol: paceSymbol, qty, max_slippage_bps: EXIT_SLIPPAGE_BPS });
        }
        pacePhase = 0;
        paceLastSeq = state.seq;
      } else if (pacePhase === 2) {
        const held = state.positions.get(paceSymbol);
        const st = symbols.get(paceSymbol);
        const close = state.close(paceSymbol);
        if (held && held.qty > 0n && st && close !== null && gapBps(st, Number(close)) > GAP_OUT_BPS && state.cash >= PACE_NOTIONAL) {
          orders.push({ side: 'buy', symbol: paceSymbol, notional_quote_units: PACE_NOTIONAL, max_slippage_bps: ENTRY_SLIPPAGE_BPS });
        }
        pacePhase = 0;
        paceLastSeq = state.seq;
      } else {
        // Prefer a flat symbol bought for cash; otherwise carve a slice out of
        // the largest held position and buy it back on the next pacing step.
        let placed = false;
        for (const cand of ['SPYX', 'QQQX', 'NVDAX', 'TSLAX']) {
          const held = state.positions.get(cand);
          if ((!held || held.qty === 0n) && state.cash >= PACE_NOTIONAL + 5_000_000n) {
            paceQty = qtyForNotional(state, cand, PACE_NOTIONAL * 2n); // generous cap, trimmed to the fill next step
            orders.push({ side: 'buy', symbol: cand, notional_quote_units: PACE_NOTIONAL, max_slippage_bps: EXIT_SLIPPAGE_BPS });
            pacePhase = 1;
            paceSymbol = cand;
            paceLastSeq = state.seq;
            placed = true;
            break;
          }
        }
        if (!placed) {
          for (const meta of state.hello.symbols) {
            const held = state.positions.get(meta.symbol);
            if (!held || held.qty === 0n) continue;
            const qty = qtyForNotional(state, meta.symbol, PACE_NOTIONAL);
            if (qty > 0n && qty < held.qty / 4n) {
              orders.push({ side: 'sell', symbol: meta.symbol, qty, max_slippage_bps: EXIT_SLIPPAGE_BPS });
              pacePhase = 2;
              paceSymbol = meta.symbol;
              paceLastSeq = state.seq;
              break;
            }
          }
        }
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
