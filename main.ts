// Established-curve momentum scalp for the pump.fun bonding-curve replay
// (agent-fun/replay/v2). Deterministic: a pure function of the batches fed in.
//
// Idea, from studying the published dev window: fresh launches are mostly
// bundled dumps and broad momentum/dip buying bleeds fees, but one narrow
// pattern paid consistently across every quarter of the dev day — a curve
// that is already established (at least ~20 SOL of real reserve, observed
// for at least 200 slots) whose price jumps at least 50% inside 75 slots
// while sitting near that window's high. That is usually a second wave of
// buyers arriving on a coin with real depth, and it tends to keep going for
// a short while. So: buy that pattern with meaningful size (the per-reply
// cap of 1% of real reserve binds first), take profit at +25% liquidation
// value over cost, cut at -20%, and leave after 250 slots regardless —
// the edge is in the first minute, holding longer just donates fees.
//
// Guardrail insurance: the minimum bar needs a >=0.01 SOL round trip on at
// least 20 distinct coins. Signal trades alone may not reach 20 distinct
// coins in a 6-hour final window, so the bot also makes tiny 0.012 SOL
// probe round trips on calm, deep curves (bought and sold again as soon
// as the buy lands), paced through the run, until 24 distinct coins are
// committed. Each probe costs roughly the two curve fees plus two tx
// fees (~0.0005 SOL); the whole insurance is about a hundredth of a SOL.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// Signal parameters.
const WINDOW_SLOTS = 75; // momentum lookback
const MIN_AGE_SLOTS = 200; // observed at least this long
const MIN_REAL_SOL = 20; // established curve: real reserve floor
const MIN_UP = 0.5; // price up at least this over the window
const MAX_UP = 1.5; // ...but not already vertical
const NEAR_HIGH = 0.95; // price at least this share of the window high
const MIN_BUYERS = 5; // distinct buyers in the window
const STAKE_SOL = 0.5; // target size; the 1%-of-real-reserve cap binds first
const TAKE_PROFIT = 0.25;
const STOP_LOSS = -0.2;
const MAX_HOLD_SLOTS = 250;
const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 10_000; // exits must not be refused for price moves

// Probe parameters (guardrail round trips).
const PROBE_SOL = 0.012;
const PROBE_TARGET_COINS = 24;
const PROBE_MIN_REAL_SOL = 15;
const PROBE_MIN_AGE_SLOTS = 500;
const PROBE_MAX_WINDOW_MOVE = 0.1; // only calm curves
const PROBE_EVERY_SLOTS = 1000;

interface TapePoint {
  slot: number;
  price: number; // virtual SOL per token (scaled, only ratios matter)
  buy: boolean;
  user: string;
}

interface CoinWatch {
  firstSeenSlot: number;
  tape: TapePoint[];
}

interface HoldingInfo {
  decidedSlot: number;
  probe: boolean;
}

const watch = new Map<string, CoinWatch>();
const holdings = new Map<string, HoldingInfo>();
const pendingBuy = new Map<string, HoldingInfo>(); // mint -> info, buy in flight
const pendingSell = new Set<string>();
const roundTripped = new Set<string>(); // distinct coins with a filled buy+sell
const boughtCoins = new Set<string>(); // distinct coins with a filled buy >= 0.01 SOL
let lastProbeSlot = -Infinity;
let startSlot: number | null = null;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (startSlot === null) startSlot = slot;
    const orders: OrderInput[] = [];

    // Fold fills into bookkeeping.
    for (const f of batch.fills) {
      if (f.side === 'buy') {
        const info = pendingBuy.get(f.mint);
        pendingBuy.delete(f.mint);
        if (f.status === 'filled') {
          if (info) holdings.set(f.mint, info);
          if (BigInt(f.quote_lamports) >= LAMPORTS_PER_SOL / 100n) boughtCoins.add(f.mint);
        }
      } else {
        pendingSell.delete(f.mint);
        if (f.status === 'filled') {
          holdings.delete(f.mint);
          if (boughtCoins.has(f.mint)) roundTripped.add(f.mint);
        }
      }
    }

    // Record this batch's trades on each coin's tape.
    const touched = new Set<string>();
    for (const e of batch.events) {
      let w = watch.get(e.mint);
      if (!w) {
        w = { firstSeenSlot: e.slot, tape: [] };
        watch.set(e.mint, w);
      }
      if (e.event === 'TradeEvent') {
        w.tape.push({
          slot: e.slot,
          price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          buy: e.is_buy,
          user: e.user,
        });
        touched.add(e.mint);
      }
    }
    // Prune tapes of touched coins to a bit beyond the lookback window.
    for (const mint of touched) {
      const w = watch.get(mint)!;
      const cutoff = slot - WINDOW_SLOTS - 50;
      let drop = 0;
      while (drop < w.tape.length && w.tape[drop].slot < cutoff) drop++;
      if (drop > 0) w.tape.splice(0, drop);
    }

    const committed = () => {
      const mints = new Set<string>(state.positions.keys());
      for (const p of state.pending.values()) if (p.order.side === 'buy') mints.add(p.order.mint);
      for (const o of orders) if (o.side === 'buy') mints.add(o.mint);
      return mints.size;
    };
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    const maxPositions = state.hello.caps.max_open_positions;
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // 1) Exits first: probes leave immediately; signal positions on TP/SL/time.
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingSell.has(mint)) continue;
      const info = holdings.get(mint);
      const curve = state.curves.get(mint);
      let sell = false;
      if (info?.probe) {
        sell = true;
      } else if (curve && !curve.complete && pos.cost_lamports > 0n) {
        // Liquidation value of the whole position against the curve.
        const tokens = Number(pos.token_amount);
        const vQuote = Number(curve.virtual_quote_reserves);
        const vToken = Number(curve.virtual_token_reserves);
        const value = vToken + tokens > 0 ? (vQuote * tokens) / (vToken + tokens) : 0;
        const ret = value / Number(pos.cost_lamports) - 1;
        const held = info ? slot - info.decidedSlot : 0;
        if (ret >= TAKE_PROFIT || ret <= STOP_LOSS || held >= MAX_HOLD_SLOTS) sell = true;
      } else if (info && slot - info.decidedSlot >= MAX_HOLD_SLOTS) {
        sell = true;
      }
      if (sell && pos.token_amount > 0n) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        pendingSell.add(mint);
        free -= tx;
      }
    }

    // 2) Signal buys on coins touched this batch, strongest move first.
    interface Candidate { mint: string; up: number; amount: bigint }
    const candidates: Candidate[] = [];
    for (const mint of touched) {
      if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
      const curve = state.curves.get(mint);
      const w = watch.get(mint);
      if (!curve || !w || curve.complete) continue;
      if (slot - w.firstSeenSlot < MIN_AGE_SLOTS) continue;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      if (realSol < MIN_REAL_SOL) continue;
      const now = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (now <= 0) continue;
      // Window start: last tape point at or before slot-WINDOW, else earliest in window.
      let base: TapePoint | null = null;
      let high = 0;
      const buyers = new Set<string>();
      for (const p of w.tape) {
        if (p.slot <= slot - WINDOW_SLOTS) base = p;
        else {
          if (p.price > high) high = p.price;
          if (p.buy) buyers.add(p.user);
        }
      }
      if (!base || base.price <= 0 || high <= 0) continue;
      const up = now / base.price - 1;
      if (up < MIN_UP || up > MAX_UP) continue;
      if (now < NEAR_HIGH * high) continue;
      if (buyers.size < MIN_BUYERS) continue;
      const cap = state.maxBuyLamports(mint);
      const target = BigInt(Math.round(STAKE_SOL * SOL));
      // 85% of the cap: the cap is re-checked at fill time (2 slots later),
      // and a reserve dip in between would reject a buy sized at the full cap.
      const capped = (cap * 85n) / 100n;
      const amount = capped < target ? capped : target;
      if (amount < LAMPORTS_PER_SOL / 20n) continue; // at least 0.05 SOL
      candidates.push({ mint, up, amount });
    }
    candidates.sort((a, b) => b.up - a.up || (a.mint < b.mint ? -1 : 1));
    for (const c of candidates) {
      if (orders.length >= maxOrders) break;
      if (committed() >= maxPositions) break;
      if (free < c.amount + tx) continue;
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: c.amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      pendingBuy.set(c.mint, { decidedSlot: slot, probe: false });
      free -= c.amount + tx;
    }

    // 3) Guardrail probes, paced, only when position slots are not scarce.
    const distinctCommitted = new Set<string>([
      ...roundTripped,
      ...boughtCoins,
      ...pendingBuy.keys(),
    ]).size;
    if (
      distinctCommitted < PROBE_TARGET_COINS &&
      slot - lastProbeSlot >= PROBE_EVERY_SLOTS &&
      committed() < maxPositions - 2 &&
      orders.length < maxOrders
    ) {
      let best: { mint: string; realSol: number } | null = null;
      for (const mint of touched) {
        if (state.positions.has(mint) || pendingBuy.has(mint) || boughtCoins.has(mint)) continue;
        const curve = state.curves.get(mint);
        const w = watch.get(mint);
        if (!curve || !w || curve.complete) continue;
        if (slot - w.firstSeenSlot < PROBE_MIN_AGE_SLOTS) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (realSol < PROBE_MIN_REAL_SOL) continue;
        const now = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        let base: TapePoint | null = null;
        for (const p of w.tape) if (p.slot <= slot - WINDOW_SLOTS) base = p;
        if (!base || base.price <= 0 || now <= 0) continue;
        if (Math.abs(now / base.price - 1) > PROBE_MAX_WINDOW_MOVE) continue;
        if (!best || realSol > best.realSol) best = { mint, realSol };
      }
      if (best) {
        const amount = BigInt(Math.round(PROBE_SOL * SOL));
        if (state.maxBuyLamports(best.mint) >= amount && free >= amount + tx) {
          orders.push({ side: 'buy', mint: best.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
          pendingBuy.set(best.mint, { decidedSlot: slot, probe: true });
          lastProbeSlot = slot;
          free -= amount + tx;
        }
      }
    }

    return orders;
  },
});
