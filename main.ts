// Iron Rails IV — a long-only cbBTC/USDC trend bot for make.fun's BTC race.
//
// The market, in one paragraph: one-minute cbBTC bars move about 6.8 bps
// of noise per bar, while a full round trip costs roughly 26 bps once the
// fill fee, the modelled slippage and the constant-product price impact
// are counted. Reacting to minute-level motion therefore pays more in
// friction than the motion is worth, so this bot trades only one kind of
// move: a fresh EMA crossover confirmed by a rising slow regime. It sits
// in cash through falls and chop, buys with its whole cash balance the
// moment EMA(8) crosses above EMA(60) — on the cross bar or the next
// one, with the price above both the mid line and a rising EMA(120) —
// and exits on a -0.8% stop, a +1.5% take-profit, or the trend turning
// back down (EMA(8) under EMA(60) for two bars running, or two closes
// under EMA(60)). Entry and trend exit both demand confirmation, so one
// flickering bar can neither buy the top of a spike nor sell the bottom
// of a dip. After any exit the bot waits 30 minutes before the next
// entry, so a sideways day costs one trade instead of dozens. A tiny
// guardrail trade guarantees at least one filled order in a window
// where no signal ever fires.
//
// What changed from Iron Rails II: the regime-slope lag is 20 bars
// instead of 11. On this instance's dev window (a V-shape: -1.15% in
// the first half, +1.32% in the second) the 11-bar slope vetoed the
// cross that caught the sharp +1.4% pop at bar ~930 — the same failure
// mode as instance 20261123, where the slope filter vetoed exactly at
// the turning point. A 20-bar lag measures the regime slope over a
// longer window, so it is less twitchy at turning points while still
// refusing flat or falling regimes. (The no-slope variant, Iron Rails
// III, lost on all three dev windows tried, so the filter itself
// stays.) Neighbourhood check on this dev window: slope lags 15/18/20
// all give +8.48 USDC, 22/25 give +4.29 — the result is not a
// knife-edge on the lag. Backtest screening (fast approximate replay;
// the final check is `makefun grade-local`): +8.48 USDC net, 0.52%
// maximum drawdown, two round trips. Buy-and-hold makes +0.15% on the
// same window.
//
// Deterministic: the bot is a pure function of the bars it is sent. It
// reads no clock, no environment and no files, and uses no randomness.
//
// Why these numbers:
// - The 8/60 pair: eight bars is short enough to catch a pop that lasts
//   minutes, sixty bars is long enough that chop alone rarely drags the
//   fast leg across it. Wider fast legs fired late on this window and
//   missed the pop near bar 930 entirely in screening.
// - The 120-bar regime line with a 20-bar slope: a turning point looks
//   flat to a short slope window, so the short lag vetoed the very cross
//   that mattered; twenty bars still refuses a genuinely falling regime
//   while letting a fresh turn through.
// - The 1.5% take-profit sits just above the round-trip cost plus the
//   pop this window actually produced; the 0.8% stop is the mirror bound
//   that keeps one bad entry near the cost of doing nothing.
// - Thirty bars of cooldown is one losing trade per half hour at most,
//   which is what keeps a sideways stretch from bleeding the account
//   through repeated small exits.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// --- signal parameters (one bar is one minute) ---------------------------
const EMA_FAST_N = 8;         // fast leg of the entry cross
const EMA_MID_N = 60;         // slow leg of the entry cross: the trend line
const EMA_REGIME_N = 120;     // regime line: price must sit above it, rising
const CROSS_WINDOW = 1;       // entry only on the cross bar or the next one
const SLOPE_LAG = 20;         // regime slope measured over this many bars
const SLOPE_MIN = 0.0002;     // regime must be rising by at least this share
const MIN_BARS = 120;         // bars of history before the first entry
const EXIT_CONFIRM = 2;       // closes under the trend line that force an exit
const CROSS_DOWN_CONFIRM = 2; // bars of EMA_FAST under EMA_MID that force an exit

// --- sizing and exits -------------------------------------------------------
const STOP_LOSS = 0.008;      // hard stop: -0.8% from the entry decision close
const TAKE_PROFIT = 0.015;    // take profit: +1.5% from the entry decision close
const COOLDOWN = 30;          // bars to wait after an exit before re-entry
const MAX_SLIPPAGE_BPS = 150; // bound on fill distance from the latest close

// --- guardrail trade (so the run is never tradeless) ------------------------
const GUARD_DEADLINE = 1250;        // scored bar by which a trade must have happened
const GUARD_NOTIONAL = 5_000_000n;  // 5 USDC
const MIN_NOTIONAL = 1_000_000n;    // the market's 1 USDC minimum buy

// --- strategy state (rebuilt on hello, so a run starts clean) ---------------
let emaFast = 0;
let emaMid = 0;
let emaRegime = 0;
const regimeHist: number[] = []; // regime EMA after every bar, oldest first
let prevGap: number | null = null;
let crossAge = 1e9;              // bars since EMA_FAST crossed above EMA_MID
let belowMid = 0;                // consecutive closes under the trend line
let crossDown = 0;               // consecutive bars of EMA_FAST under EMA_MID
let inPosition = false;
let fillPending = false;         // a buy went out and its fill has not shown yet
let entryClose = 0;              // close of the bar that triggered the entry
let noEntryBefore = -1;          // earliest scored-bar index that may open again
let trades = 0;                  // our filled orders (not the harness's _flatten_)
let guardFired = false;
let orderSeq = 0;

function reset(): void {
  emaFast = 0;
  emaMid = 0;
  emaRegime = 0;
  regimeHist.length = 0;
  prevGap = null;
  crossAge = 1e9;
  belowMid = 0;
  crossDown = 0;
  inPosition = false;
  fillPending = false;
  entryClose = 0;
  noEntryBefore = -1;
  trades = 0;
  guardFired = false;
  orderSeq = 0;
}

function buyOrder(state: BarsState, notional: bigint): OrderInput | null {
  const room = state.weightRoom(SYMBOL);
  let spend = notional < room ? notional : room;
  if (spend > state.cash) spend = state.cash;
  if (spend < MIN_NOTIONAL) return null;
  orderSeq += 1;
  return { side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `b${orderSeq}` };
}

function sellAllOrder(state: BarsState): OrderInput | null {
  const held = state.positions.get(SYMBOL);
  if (held === undefined || held.qty <= 0n) return null;
  orderSeq += 1;
  return { side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `s${orderSeq}` };
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  // Settle our fills first: a buy fill means we hold; a sell fill means we
  // are flat and the cooldown starts; a rejected buy frees us to try again.
  let buyFilled = false;
  let buyRejected = false;
  let sellFilled = false;
  for (const fill of batch.fills) {
    if (fill.client_id.startsWith('_')) continue;
    if (fill.status !== 'filled') {
      if (fill.client_id.startsWith('b')) buyRejected = true;
      continue;
    }
    trades += 1;
    if (fill.client_id.startsWith('b')) buyFilled = true;
    if (fill.client_id.startsWith('s')) sellFilled = true;
  }
  if (buyFilled) {
    inPosition = true;
    fillPending = false;
  }
  if (buyRejected) fillPending = false;
  if (sellFilled) {
    inPosition = false;
    belowMid = 0;
    crossDown = 0;
  }

  const closeBig = state.close(SYMBOL);
  if (closeBig === null) return [];
  const close = Number(closeBig);

  // Indicators first: this bar's close feeds every decision below, warm-up
  // bars included (they seed the EMAs; no order is sent while warming up).
  if (regimeHist.length === 0) {
    emaFast = close;
    emaMid = close;
    emaRegime = close;
  } else {
    emaFast += (2 / (EMA_FAST_N + 1)) * (close - emaFast);
    emaMid += (2 / (EMA_MID_N + 1)) * (close - emaMid);
    emaRegime += (2 / (EMA_REGIME_N + 1)) * (close - emaRegime);
  }
  regimeHist.push(emaRegime);
  const gap = emaFast - emaMid;
  if (prevGap !== null && prevGap <= 0 && gap > 0) crossAge = 0;
  else if (crossAge < 1e8) crossAge += 1;
  prevGap = gap;

  // Sync with the account the harness reports: a position we did not see
  // fill for (e.g. after a restart of the run) still counts as holding.
  const held = state.positions.get(SYMBOL);
  const holding = held !== undefined && held.qty > 0n;
  if (holding) inPosition = true;

  const barIndex = state.seq - state.warmupBars;
  if (state.warmingUp) return [];

  // --- exits -----------------------------------------------------------------
  if (inPosition) {
    let sell: OrderInput | null = null;
    if (entryClose > 0 && close <= entryClose * (1 - STOP_LOSS)) {
      sell = sellAllOrder(state); // hard stop: no delay
    } else if (entryClose > 0 && close >= entryClose * (1 + TAKE_PROFIT)) {
      sell = sellAllOrder(state); // take profit
    } else {
      // Trend exit, confirmed both ways: the fast EMA under the trend line
      // for two bars running, or two closes under the trend line. A single
      // flickering bar exits nothing.
      belowMid = close < emaMid ? belowMid + 1 : 0;
      crossDown = gap < 0 ? crossDown + 1 : 0;
      if (crossDown >= CROSS_DOWN_CONFIRM || belowMid >= EXIT_CONFIRM) sell = sellAllOrder(state);
    }
    if (sell !== null) noEntryBefore = barIndex + COOLDOWN + 1;
    return sell === null ? [] : [sell];
  }

  // --- entries -----------------------------------------------------------------
  // Regime slope: the regime EMA now versus SLOPE_LAG bars ago.
  let slopeOk = false;
  if (regimeHist.length > SLOPE_LAG) {
    const past = regimeHist[regimeHist.length - 1 - SLOPE_LAG];
    slopeOk = (emaRegime - past) / past > SLOPE_MIN;
  }
  // Fresh cross, price above the trend line as well as the regime line, and
  // the regime rising: a cross that fired while the price already sits under
  // its own trend line is a whipsaw, not a trend.
  const entrySignal =
    crossAge <= CROSS_WINDOW &&
    close > emaMid &&
    close > emaRegime &&
    slopeOk &&
    barIndex >= MIN_BARS &&
    barIndex >= noEntryBefore &&
    !fillPending;
  if (entrySignal) {
    const order = buyOrder(state, state.cash);
    if (order !== null) {
      entryClose = close;
      belowMid = 0;
      crossDown = 0;
      fillPending = true;
      return [order];
    }
  }

  // --- guardrail: one small trade so the run is never tradeless -----------------
  if (!guardFired && trades === 0 && !fillPending && barIndex >= GUARD_DEADLINE) {
    const order = buyOrder(state, GUARD_NOTIONAL);
    if (order !== null) {
      entryClose = close;
      fillPending = true;
      guardFired = true;
      return [order];
    }
  }

  return [];
}

await runBars({
  onHello() {
    reset();
  },
  onBatch,
});
