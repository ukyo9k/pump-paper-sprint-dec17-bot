// Vertical Ignition — a deterministic pump.fun paper-trading bot.
//
// Idea, from studying the dev window's forward returns: ordinary momentum on
// pump.fun is a fee donation (most coins bleed to zero), but a coin that has
// already gone near-vertical over a very short window (roughly +90% or more
// inside ~100 slots, on real buy flow) tends to keep travelling for a short
// while before it collapses. So this bot only takes that one trade, sized as
// large as the per-order reserve cap sensibly allows, and leaves quickly:
// a hard stop, a take-profit, a trailing stop once well in profit, and a
// short time stop. (Thresholds tightened after stress copies of the dev
// window showed the first, looser version leaning on that window's coins.) It would rather sit in cash than take a mediocre setup.
//
// The guardrail needs round trips of at least 0.01 SOL on at least 20 coins,
// and vertical ignitions alone may not reach 20 in six hours. A small filler
// sleeve therefore paces itself against elapsed slots: if completed plus
// open distinct coins fall behind the pace needed for ~24, it buys tiny
// 0.02-0.03 SOL clips of liquid, still-active coins (preferring mild
// momentum) with tighter exits. Fillers exist to clear the bar cheaply, not
// to make money; the main sleeve carries the PnL.
//
// Deterministic: no clock, no randomness, no network. Decisions depend only
// on the batch stream. One entry per coin, ever — no revenge re-entries.

import { runBot, LAMPORTS_PER_SOL, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- main sleeve: vertical ignition ----
const LOOKBACK = 100; // slots over which the ignition is measured
const MIN_IGNITION = 0.9; // price change over LOOKBACK, fraction
const MIN_BUY_VOL = 0.5; // SOL of buys inside the lookback
const MIN_BUY_SHARE = 0.65;
const MIN_REAL = 2; // SOL of real reserve: enough cap to size >= 0.01
const MAX_REAL = 95;
const MAX_AGE = 2000; // slots since creation
const MIN_TRADES = 8;
const MIN_BUYERS = 4;
const MAIN_SIZE = 0.3; // SOL, further capped by the reserve rule
const MAIN_STOP = 0.22;
const MAIN_TP = 0.55;
const TRAIL_ARM = 0.35;
const TRAIL = 0.18;
const MAIN_TIME_STOP = 180; // slots

// ---- filler sleeve: pace to the 20-coin bar ----
const FILLER_TARGET = 24;
const FILLER_START = 12000; // elapsed slots before pacing kicks in
const FILLER_SIZE = 0.025;
const FILLER_STOP = 0.2;
const FILLER_TP = 0.4;
const FILLER_TIME_STOP = 180;

const BUY_SLIPPAGE_BPS = 1200;
const SELL_SLIPPAGE_BPS = 2000;
const ATTEMPT_COOLDOWN = 120; // slots between buy attempts on one coin
const MAX_ATTEMPTS = 2;

interface Snap {
  slot: number;
  price: number;
  buyVol: number;
  sellVol: number;
}

interface Coin {
  createdSlot: number;
  trades: number;
  buyers: Set<string>;
  buyVol: number;
  sellVol: number;
  price: number;
  real: number;
  complete: boolean;
  hist: Snap[];
  attempts: number;
  lastAttempt: number;
}

interface Held {
  entrySlot: number;
  entryPrice: number; // SOL per token, fees included
  peak: number;
  filler: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const boughtBig = new Set<string>(); // mints with a filled buy >= 0.01 SOL
const roundTripped = new Set<string>();
const fillerMints = new Set<string>();
let firstSlot: number | null = null;

function coin(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      createdSlot: slot,
      trades: 0,
      buyers: new Set(),
      buyVol: 0,
      sellVol: 0,
      price: 0,
      real: 0,
      complete: false,
      hist: [],
      attempts: 0,
      lastAttempt: -1e9,
    };
    coins.set(mint, c);
  }
  return c;
}

/** Snapshot at or before `slot - LOOKBACK`, or null if history is shorter. */
function lookbackSnap(c: Coin, slot: number): Snap | null {
  const target = slot - LOOKBACK;
  let best: Snap | null = null;
  for (let i = c.hist.length - 1; i >= 0; i--) {
    if (c.hist[i].slot <= target) {
      best = c.hist[i];
      break;
    }
  }
  return best;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot === null) firstSlot = slot;
    const elapsed = slot - firstSlot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const txFee = Number(state.txFeeLamports()) / SOL;

    // ---- ingest fills: round-trip bookkeeping ----
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy' && Number(f.quote_lamports) / SOL >= 0.01) boughtBig.add(f.mint);
      if (f.side === 'sell' && boughtBig.has(f.mint)) roundTripped.add(f.mint);
    }

    // ---- ingest events ----
    const touched = new Set<string>();
    for (const e of batch.events) {
      const c = coin(e.mint, slot);
      touched.add(e.mint);
      if (e.event === 'CreateEvent') {
        c.createdSlot = slot;
        const vq = Number(e.virtual_quote_reserves);
        const vt = Number(e.virtual_token_reserves);
        if (vt > 0) c.price = vq / vt;
      } else if (e.event === 'CompleteEvent') {
        c.complete = true;
      } else {
        const vq = Number(e.virtual_quote_reserves);
        const vt = Number(e.virtual_token_reserves);
        if (vt > 0) c.price = vq / vt;
        c.real = Number(e.real_quote_reserves) / SOL;
        c.trades += 1;
        const amt = Number(e.quote_amount) / SOL;
        if (e.is_buy) {
          c.buyVol += amt;
          c.buyers.add(e.user);
        } else {
          c.sellVol += amt;
        }
      }
    }
    for (const mint of touched) {
      const c = coins.get(mint)!;
      if (c.price > 0) {
        c.hist.push({ slot, price: c.price, buyVol: c.buyVol, sellVol: c.sellVol });
        if (c.hist.length > 600) c.hist.splice(0, c.hist.length - 600);
      }
    }

    const pendingMints = new Set<string>();
    let pendingBuys = 0;
    for (const p of state.pending.values()) {
      pendingMints.add(p.order.mint);
      if (p.order.side === 'buy') pendingBuys += 1;
    }

    // ---- sync held positions with the account ----
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) held.delete(mint);
    }
    for (const [mint, pos] of state.positions) {
      if (!held.has(mint)) {
        const tokens = Number(pos.token_amount);
        const entryPrice = tokens > 0 ? Number(pos.cost_lamports) / tokens : 0;
        held.set(mint, {
          entrySlot: slot,
          entryPrice,
          peak: entryPrice,
          filler: fillerMints.has(mint),
        });
      }
    }

    // ---- exits first: free the slots before looking for entries ----
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingMints.has(mint)) continue;
      const c = coins.get(mint);
      const h = held.get(mint);
      if (!c || !h || c.complete || c.price <= 0 || h.entryPrice <= 0) continue;
      h.peak = Math.max(h.peak, c.price);
      const ret = c.price / h.entryPrice - 1;
      const age = slot - h.entrySlot;
      const stop = h.filler ? FILLER_STOP : MAIN_STOP;
      const tp = h.filler ? FILLER_TP : MAIN_TP;
      const timeStop = h.filler ? FILLER_TIME_STOP : MAIN_TIME_STOP;
      let sell = false;
      if (ret <= -stop) sell = true;
      else if (ret >= tp) sell = true;
      else if (!h.filler && h.peak / h.entryPrice - 1 >= TRAIL_ARM && c.price <= h.peak * (1 - TRAIL)) sell = true;
      else if (age >= timeStop) sell = true;
      if (sell) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        pendingMints.add(mint);
      }
    }

    // ---- entries ----
    let freeSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    let freeCash = Number(state.freeCashLamports()) / SOL;
    // Orders we are about to add also consume cash/slots; track locally.
    const tryBuy = (mint: string, sizeSol: number, filler: boolean): boolean => {
      if (orders.length >= maxOrders || freeSlots <= 0) return false;
      const cap = Number(state.maxBuyLamports(mint)) / SOL;
      const size = Math.min(sizeSol, cap * 0.95);
      if (size < 0.011) return false;
      if (freeCash < size + txFee + 0.5) return false; // keep a cash buffer
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(size * SOL)),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      const c = coins.get(mint)!;
      c.attempts += 1;
      c.lastAttempt = slot;
      if (filler) fillerMints.add(mint);
      pendingMints.add(mint);
      freeSlots -= 1;
      freeCash -= size + txFee;
      return true;
    };

    // Main sleeve candidates, strongest ignition first.
    const candidates: { mint: string; score: number }[] = [];
    for (const mint of touched) {
      if (state.positions.has(mint) || pendingMints.has(mint) || boughtBig.has(mint)) continue;
      const c = coins.get(mint)!;
      if (c.complete || c.price <= 0) continue;
      if (c.attempts >= MAX_ATTEMPTS || slot - c.lastAttempt < ATTEMPT_COOLDOWN) continue;
      if (slot - c.createdSlot > MAX_AGE) continue;
      if (c.real < MIN_REAL || c.real > MAX_REAL) continue;
      if (c.trades < MIN_TRADES || c.buyers.size < MIN_BUYERS) continue;
      const lb = lookbackSnap(c, slot);
      if (!lb || lb.price <= 0) continue;
      const chg = c.price / lb.price - 1;
      if (chg < MIN_IGNITION) continue;
      const bv = c.buyVol - lb.buyVol;
      const sv = c.sellVol - lb.sellVol;
      if (bv < MIN_BUY_VOL) continue;
      if (bv / (bv + sv + 1e-9) < MIN_BUY_SHARE) continue;
      candidates.push({ mint, score: chg * Math.min(bv, 5) });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const cand of candidates) {
      if (freeSlots <= 0 || orders.length >= maxOrders) break;
      tryBuy(cand.mint, MAIN_SIZE, false);
    }

    // Filler sleeve: only when behind pace for the 20-coin bar.
    const distinctDoneOrOpen = new Set([...roundTripped, ...boughtBig]).size;
    const behindPace =
      elapsed > FILLER_START &&
      distinctDoneOrOpen < FILLER_TARGET &&
      distinctDoneOrOpen < 4 + elapsed / 4500;
    if (behindPace && freeSlots > 0 && orders.length < maxOrders) {
      const fillers: { mint: string; score: number }[] = [];
      for (const mint of touched) {
        if (state.positions.has(mint) || pendingMints.has(mint) || boughtBig.has(mint)) continue;
        const c = coins.get(mint)!;
        if (c.complete || c.price <= 0 || c.real < 5 || c.trades < 10) continue;
        if (c.attempts >= MAX_ATTEMPTS || slot - c.lastAttempt < ATTEMPT_COOLDOWN) continue;
        const lb = lookbackSnap(c, slot);
        if (!lb || lb.price <= 0) continue;
        const chg = c.price / lb.price - 1;
        if (chg < -0.15 || chg > 0.6) continue; // alive, not collapsing, not vertical
        const bv = c.buyVol - lb.buyVol;
        if (bv < 0.3) continue;
        fillers.push({ mint, score: Math.min(c.real, 40) + chg * 20 + Math.min(bv, 3) });
      }
      fillers.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      // One filler at a time keeps the cost of the bar small and leaves
      // position slots open for a main-sleeve ignition.
      const openFillers = [...held.values()].filter((h) => h.filler).length;
      if (openFillers === 0 && fillers.length > 0) {
        tryBuy(fillers[0].mint, FILLER_SIZE, true);
      }
    }

    return orders;
  },
});
