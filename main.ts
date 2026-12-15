// Launch-window momentum sniper for the pumpfun-replay/v2 paper arena.
// Idea: most launches die; the few that run show it in the first slots —
// several distinct non-creator buyers paying real size, almost no selling,
// the creator still holding, and price not yet run away from the open.
// Buy only that signature, size small, never add, and leave
// fast on take-profit, stop-loss, creator exit, staleness, or age.
// Deterministic: no clock, no network, no randomness; event order only.
import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;
// --- entry signature (young coins only) ---
const AGE_MIN = 1; // slots after create before a snipe may fire
const AGE_MAX = 6;
const BUYERS_MIN = 4; // distinct non-creator buyers
const BUYERS_MAX = 6;
const AVG_BUY_MIN = 0.5; // SOL per non-creator buy, average
const TOTAL_BUY_MIN = 1.0; // SOL of non-creator buys
const SELL_RATIO_MAX = 0.35; // sell SOL / (buy + sell SOL)
const DEV_BUY_MAX = 1.5; // creator's own buys, SOL
const REAL_MIN = 3; // real SOL reserve window
const REAL_MAX = 45;
const RUNUP_MAX = 1.25; // price vs create price
const FLOW_SLOTS = 10; // net-flow lookback, must stay positive
// --- sizing and exits ---
const STAKE = 150_000_000n; // 0.15 SOL, further capped by the 1%-of-reserve rule
const ADD_AT = 99; // adds disabled: stress median/p10 beat every add variant
const TAKE_PROFIT = 1.55;
const STOP_LOSS = 0.78;
const TRAIL_ARM = 1.60; // trailing exit arms at this peak ratio...
const TRAIL_GIVEBACK = 0.65; // ...and fires below peak * this
const STALE_SLOTS = 40; // no trades for this long while not winning: leave
const MAX_HOLD = 600; // slots, hard age cap on a position
const BUY_SLIPPAGE_BPS = 2000;
const SELL_SLIPPAGE_BPS = 3000;
// --- guardrail pacing: >=20 round trips of >=0.01 SOL, drawdown <=50% ---
const PROBE_AFTER_SLOTS = 20000;
const PROBE_TARGET = 22;
const PROBE_STAKE = 50_000_000n;

interface Young {
  born: number;
  creator: string;
  openPrice: number;
  buyers: Set<string>;
  buySol: number;
  sellSol: number;
  devBuySol: number;
  creatorSold: boolean;
  flow: { slot: number; net: number }[];
}

interface Held {
  since: number;
  peak: number;
  added: boolean;
  lastTrade: number;
}

const young = new Map<string, Young>();
const held = new Map<string, Held>();
const finished = new Set<string>(); // mints already traded: never re-enter
let firstSlot = -1;
let roundTrips = 0;

function priceOf(vq: bigint, vt: bigint): number {
  return vt === 0n ? 0 : Number(vq) / Number(vt);
}

function observe(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      young.set(e.mint, {
        born: e.slot,
        creator: e.creator,
        openPrice: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
        buyers: new Set(),
        buySol: 0,
        sellSol: 0,
        devBuySol: 0,
        creatorSold: false,
        flow: [],
      });
    } else if (e.event === 'TradeEvent') {
      const sol = Number(BigInt(e.quote_amount)) / 1e9;
      const h = held.get(e.mint);
      if (h) h.lastTrade = e.slot;
      const y = young.get(e.mint);
      if (!y) continue;
      y.flow.push({ slot: e.slot, net: e.is_buy ? sol : -sol });
      if (e.is_buy) {
        if (e.user === y.creator) y.devBuySol += sol;
        else { y.buyers.add(e.user); y.buySol += sol; }
      } else {
        y.sellSol += sol;
        if (e.user === y.creator) y.creatorSold = true;
      }
    } else {
      young.delete(e.mint);
    }
  }
}

function markedRatio(state: BotState, mint: string): number {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!pos || !curve || pos.cost_lamports === 0n) return 1;
  const value = Number(pos.token_amount) * priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  return value / Number(pos.cost_lamports);
}

function exits(state: BotState, batch: Batch, orders: OrderInput[]): void {
  const creatorDumped = new Set<string>();
  for (const e of batch.events) {
    if (e.event === 'TradeEvent' && !e.is_buy) {
      const y = young.get(e.mint);
      if (y && e.user === y.creator) creatorDumped.add(e.mint);
    }
  }
  for (const [mint, pos] of state.positions) {
    if (orders.length >= state.hello.caps.max_orders_per_batch) break;
    let h = held.get(mint);
    if (!h) { h = { since: batch.slot, peak: 1, added: false, lastTrade: batch.slot }; held.set(mint, h); }
    const ratio = markedRatio(state, mint);
    if (ratio > h.peak) h.peak = ratio;
    const age = batch.slot - h.since;
    const leave =
      ratio >= TAKE_PROFIT ||
      ratio <= STOP_LOSS ||
      (h.peak >= TRAIL_ARM && ratio <= h.peak * TRAIL_GIVEBACK) ||
      creatorDumped.has(mint) ||
      age >= MAX_HOLD ||
      (batch.slot - h.lastTrade >= STALE_SLOTS && ratio < 1.1);
    if (leave) {
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      finished.add(mint);
      held.delete(mint);
      roundTrips += 1;
    } else if (!h.added && ratio >= ADD_AT && age <= 120) {
      const cap = state.maxBuyLamports(mint);
      const amount = cap < STAKE ? cap : STAKE;
      if (amount >= SOL / 100n && state.freeCashLamports() > amount + state.txFeeLamports()) {
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
        h.added = true;
      }
    }
  }
  for (const mint of [...held.keys()]) if (!state.positions.has(mint)) held.delete(mint);
}

function entries(state: BotState, batch: Batch, orders: OrderInput[]): void {
  const probing =
    firstSlot >= 0 && batch.slot - firstSlot >= PROBE_AFTER_SLOTS &&
    roundTrips + state.committedPositionCount() < PROBE_TARGET;
  for (const [mint, y] of young) {
    if (orders.length >= state.hello.caps.max_orders_per_batch) break;
    const age = batch.slot - y.born;
    if (age > AGE_MAX && !held.has(mint)) { young.delete(mint); continue; }
    if (age < AGE_MIN || age > AGE_MAX) continue;
    if (finished.has(mint) || state.positions.has(mint)) continue;
    if ([...state.pending.values()].some((p) => p.order.mint === mint)) continue;
    if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= state.hello.caps.max_open_positions) break;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const real = Number(curve.real_quote_reserves) / 1e9;
    const buyers = y.buyers.size;
    const avgBuy = buyers === 0 ? 0 : y.buySol / buyers;
    const sellRatio = y.buySol + y.sellSol === 0 ? 1 : y.sellSol / (y.buySol + y.sellSol);
    const runup = y.openPrice > 0 ? priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) / y.openPrice : 99;
    const flowNet = y.flow.filter((f) => batch.slot - f.slot <= FLOW_SLOTS).reduce((s, f) => s + f.net, 0);
    const signature = probing
      ? buyers >= 3 && real >= 2 && real <= REAL_MAX && !y.creatorSold && sellRatio <= 0.5
      : buyers >= BUYERS_MIN && buyers <= BUYERS_MAX && avgBuy >= AVG_BUY_MIN &&
        y.buySol >= TOTAL_BUY_MIN && sellRatio <= SELL_RATIO_MAX && !y.creatorSold &&
        y.devBuySol <= DEV_BUY_MAX && real >= REAL_MIN && real <= REAL_MAX &&
        runup <= RUNUP_MAX && flowNet > 0;
    if (!signature) continue;
    const want = probing ? PROBE_STAKE : STAKE;
    const cap = state.maxBuyLamports(mint);
    const amount = cap < want ? cap : want;
    if (amount < SOL / 100n) continue;
    if (state.freeCashLamports() <= amount + state.txFeeLamports()) continue;
    orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
    held.set(mint, { since: batch.slot, peak: 1, added: false, lastTrade: batch.slot });
    finished.add(mint);
  }
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    observe(batch);
    const orders: OrderInput[] = [];
    exits(state, batch, orders);
    entries(state, batch, orders);
    return orders;
  },
});
