// Second-wave scalp bot for the pump.fun bonding-curve replay
// (agent-fun/replay/v2: hello -> batch/orders per slot -> done).
// Deterministic: every decision is a pure function of the batches seen so
// far. No clock, no randomness, no network, no environment reads.
//
// What this bot believes about pump.fun curves, and why:
//
// 1. A brand-new launch is a trap. Most are bundled: insiders buy in the
//    first slots and dump into whoever chases. The curve fees alone are
//    ~1.25% per side, so indiscriminate momentum or dip buying bleeds out
//    even before the dumps. This bot never touches a curve it has not
//    watched for a while, and never one without real depth behind it.
//
// 2. The one pattern worth paying fees for is a *second wave* on an
//    established curve: a coin that already holds a meaningful real SOL
//    reserve, has been trading long enough to have a tape, and then jumps
//    hard over a short window while staying near that window's high, with
//    many distinct buyers and buy-side SOL volume clearly dominating
//    sell-side volume. That reads as fresh demand arriving on a coin with
//    real liquidity, and it tends to follow through for a short while —
//    long enough to scalp, not long enough to marry.
//
// 3. Exits matter more than entries. The bot takes profit at a fixed
//    liquidation gain, trails once a position has run well past that,
//    cuts losers quickly, and leaves on a hard time stop regardless of
//    price: the edge, if any, lives in the first minute or two.
//
// 4. Guardrail insurance. Ranking requires a >= 0.01 SOL round trip on at
//    least 20 distinct coins and max drawdown <= 50%. Signal trades alone
//    might not reach 20 distinct coins in a 6-hour window, so the bot also
//    runs tiny probe round trips (buy, then sell as soon as the buy lands)
//    on calm, deep, actively-trading curves, paced across the run, until
//    comfortably past 20 distinct coins. A probe costs roughly the two
//    curve fees plus two tx fees — cheap insurance against ranking below
//    every qualifying entry.
//
// Caps respected by construction: at most hello.caps.max_open_positions
// committed mints (held + buy-pending + ordered this batch), at most
// hello.caps.max_orders_per_batch orders per reply, every buy sized under
// the per-reply cap of max_order_bps_of_real_reserve of real reserve
// (with headroom, since the cap is re-checked when the order fills two
// slots later), and buys only against free cash after pending orders.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = Number(LAMPORTS_PER_SOL);
const MIN_ROUND_TRIP = LAMPORTS_PER_SOL / 100n; // 0.01 SOL guardrail floor

// ---- second-wave signal -------------------------------------------------
const LOOKBACK = 75; // slots of tape the jump is measured over
const RECENT = 25; // slots for the "still rising right now" check
const MIN_WATCHED_SLOTS = 200; // curve must be observed at least this long
const MIN_DEPTH_SOL = 20; // established curve: real reserve floor
const JUMP_MIN = 0.5; // price up at least +50% over LOOKBACK ...
const JUMP_MAX = 1.6; // ... but not already vertical (late = exit liquidity)
const NEAR_HIGH = 0.95; // current price >= 95% of the window high
const MIN_DISTINCT_BUYERS = 5; // breadth, not one wallet painting the tape
const MIN_BUY_SHARE = 0.65; // buy SOL >= 65% of window SOL volume
const RECENT_MIN_UP = -0.05; // not already rolling over in the last RECENT slots
const BASE_STAKE_SOL = 0.5; // target size; the 1%-of-reserve cap binds first
const STRONG_JUMP = 0.9; // jumps past this get a size bump (still capped)
const STRONG_STAKE_SOL = 0.65;
const MIN_SIGNAL_SOL = 0.05; // below this the fees eat any edge
const CAP_HEADROOM_NUM = 85n; // use 85% of the size cap (re-checked at fill)
const CAP_HEADROOM_DEN = 100n;
const BUY_SLIPPAGE_BPS = 800;

// ---- exits --------------------------------------------------------------
const TAKE_PROFIT = 0.25; // liquidation value vs cost
const TRAIL_ARM = 0.35; // once peak gain reaches this, trail instead of TP
const TRAIL_GIVEBACK = 0.12; // exit if gain falls this far below its peak
const STOP_LOSS = -0.2;
const MAX_HOLD_SLOTS = 250; // hard time stop
const SELL_SLIPPAGE_BPS = 10_000; // an exit must never be refused on price
const MINT_COOLDOWN_SLOTS = 1500; // no signal re-entry on a mint we just left

// ---- guardrail probes ---------------------------------------------------
const PROBE_SOL = 0.012; // just above the 0.01 SOL round-trip floor
const PROBE_TARGET_COINS = 26; // stop probing once this many are committed
const PROBE_MIN_DEPTH_SOL = 15;
const PROBE_MIN_WATCHED_SLOTS = 500;
const PROBE_MAX_MOVE = 0.1; // only calm curves: |move| over LOOKBACK <= 10%
const PROBE_EVERY_SLOTS = 700; // pacing, so probes spread across the window
const PROBE_RESERVE_SLOTS = 2; // keep this many position slots free for signals

interface Print {
  slot: number;
  price: number; // virtual quote per virtual token; only ratios are used
  buy: boolean;
  sol: number; // quote amount of the trade, in SOL
  user: string;
}

interface Tape {
  firstSlot: number;
  prints: Print[];
  lastTradeSlot: number;
}

interface OpenTrade {
  decidedSlot: number;
  probe: boolean;
  peakGain: number; // best liquidation gain seen while held
}

const tapes = new Map<string, Tape>();
const openTrades = new Map<string, OpenTrade>(); // filled, still held
const buysInFlight = new Map<string, OpenTrade>(); // decided, not yet filled
const sellsInFlight = new Set<string>();
const filledBuyCoins = new Set<string>(); // filled buys >= 0.01 SOL
const completedCoins = new Set<string>(); // filled buy + filled sell
const cooledUntil = new Map<string, number>(); // mint -> slot signal re-entry opens
let lastProbeSlot = Number.NEGATIVE_INFINITY;

function spotPrice(virtualQuote: bigint, virtualToken: bigint): number {
  return virtualToken === 0n ? 0 : Number(virtualQuote) / Number(virtualToken);
}

/** What selling the whole position into the curve right now would gross. */
function liquidationGain(
  tokens: bigint,
  costLamports: bigint,
  virtualQuote: bigint,
  virtualToken: bigint,
): number | null {
  if (costLamports <= 0n || tokens <= 0n) return null;
  const t = Number(tokens);
  const vq = Number(virtualQuote);
  const vt = Number(virtualToken);
  if (vt + t <= 0) return null;
  return (vq * t) / (vt + t) / Number(costLamports) - 1;
}

interface WindowStats {
  basePrice: number; // last print at or before slot-LOOKBACK
  high: number;
  recentBasePrice: number | null; // last print at or before slot-RECENT
  distinctBuyers: number;
  buySol: number;
  sellSol: number;
}

function windowStats(tape: Tape, slot: number): WindowStats | null {
  let basePrice = 0;
  let high = 0;
  let recentBasePrice: number | null = null;
  const buyers = new Set<string>();
  let buySol = 0;
  let sellSol = 0;
  for (const p of tape.prints) {
    if (p.slot <= slot - LOOKBACK) {
      basePrice = p.price;
    } else {
      if (p.price > high) high = p.price;
      if (p.buy) {
        buyers.add(p.user);
        buySol += p.sol;
      } else {
        sellSol += p.sol;
      }
    }
    if (p.slot <= slot - RECENT) recentBasePrice = p.price;
  }
  if (basePrice <= 0 || high <= 0) return null;
  return { basePrice, high, recentBasePrice, distinctBuyers: buyers.size, buySol, sellSol };
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    const orders: OrderInput[] = [];
    const maxPositions = state.hello.caps.max_open_positions;
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const txFee = state.txFeeLamports();
    let freeCash = state.freeCashLamports();

    // -- bookkeeping: how did earlier orders resolve? ----------------------
    for (const fill of batch.fills) {
      if (fill.side === 'buy') {
        const trade = buysInFlight.get(fill.mint);
        buysInFlight.delete(fill.mint);
        if (fill.status === 'filled') {
          if (trade) openTrades.set(fill.mint, trade);
          if (BigInt(fill.quote_lamports) >= MIN_ROUND_TRIP) filledBuyCoins.add(fill.mint);
        }
      } else {
        sellsInFlight.delete(fill.mint);
        if (fill.status === 'filled') {
          const trade = openTrades.get(fill.mint);
          openTrades.delete(fill.mint);
          if (filledBuyCoins.has(fill.mint)) completedCoins.add(fill.mint);
          // A signal exit cools the mint down: chasing the same coin again
          // right after leaving it is how a scalp turns into a bag.
          if (trade && !trade.probe) cooledUntil.set(fill.mint, slot + MINT_COOLDOWN_SLOTS);
        }
      }
    }

    // -- tape: record this batch's trades, prune what fell out of window --
    const touched = new Set<string>();
    for (const event of batch.events) {
      let tape = tapes.get(event.mint);
      if (!tape) {
        tape = { firstSlot: event.slot, prints: [], lastTradeSlot: event.slot };
        tapes.set(event.mint, tape);
      }
      if (event.event !== 'TradeEvent') continue;
      tape.prints.push({
        slot: event.slot,
        price: spotPrice(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves)),
        buy: event.is_buy,
        sol: Number(BigInt(event.quote_amount)) / LAMPORTS,
        user: event.user,
      });
      tape.lastTradeSlot = event.slot;
      touched.add(event.mint);
    }
    for (const mint of touched) {
      const tape = tapes.get(mint)!;
      const cutoff = slot - LOOKBACK - 50;
      let drop = 0;
      while (drop < tape.prints.length && tape.prints[drop].slot < cutoff) drop++;
      if (drop > 0) tape.prints.splice(0, drop);
    }

    const committedMints = (): number => {
      const mints = new Set<string>(state.positions.keys());
      for (const pending of state.pending.values()) {
        if (pending.order.side === 'buy') mints.add(pending.order.mint);
      }
      for (const order of orders) if (order.side === 'buy') mints.add(order.mint);
      return mints.size;
    };

    // -- 1) exits first: probes leave at once, signals on TP/trail/SL/time -
    for (const [mint, position] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (sellsInFlight.has(mint) || position.token_amount <= 0n) continue;
      const trade = openTrades.get(mint);
      const curve = state.curves.get(mint);
      let exit = false;
      if (trade?.probe) {
        exit = true; // round trip done as soon as the buy has landed
      } else {
        const heldSlots = trade ? slot - trade.decidedSlot : MAX_HOLD_SLOTS;
        const gain =
          curve && !curve.complete
            ? liquidationGain(
                position.token_amount,
                position.cost_lamports,
                curve.virtual_quote_reserves,
                curve.virtual_token_reserves,
              )
            : null;
        if (gain !== null && trade) {
          if (gain > trade.peakGain) trade.peakGain = gain;
          const trailing = trade.peakGain >= TRAIL_ARM;
          if (trailing && gain <= trade.peakGain - TRAIL_GIVEBACK) exit = true;
          else if (!trailing && gain >= TAKE_PROFIT) exit = true;
          else if (gain <= STOP_LOSS) exit = true;
        }
        if (heldSlots >= MAX_HOLD_SLOTS) exit = true;
      }
      if (!exit) continue;
      orders.push({
        side: 'sell',
        mint,
        token_amount: position.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      sellsInFlight.add(mint);
      freeCash -= txFee;
    }

    // -- 2) second-wave entries on coins that traded this batch -----------
    interface Signal {
      mint: string;
      jump: number;
      amount: bigint;
    }
    const signals: Signal[] = [];
    for (const mint of touched) {
      if (state.positions.has(mint) || buysInFlight.has(mint)) continue;
      if (slot < (cooledUntil.get(mint) ?? 0)) continue;
      const curve = state.curves.get(mint);
      const tape = tapes.get(mint);
      if (!curve || !tape || curve.complete) continue;
      if (slot - tape.firstSlot < MIN_WATCHED_SLOTS) continue;
      const depthSol = Number(curve.real_quote_reserves) / LAMPORTS;
      if (depthSol < MIN_DEPTH_SOL) continue;
      const now = spotPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (now <= 0) continue;
      const stats = windowStats(tape, slot);
      if (!stats) continue;
      const jump = now / stats.basePrice - 1;
      if (jump < JUMP_MIN || jump > JUMP_MAX) continue;
      if (now < NEAR_HIGH * stats.high) continue;
      if (stats.distinctBuyers < MIN_DISTINCT_BUYERS) continue;
      const windowSol = stats.buySol + stats.sellSol;
      if (windowSol <= 0 || stats.buySol / windowSol < MIN_BUY_SHARE) continue;
      // Still rising (or at least not rolling over) into this slot: buying
      // two slots late into a move that already turned is the classic loss.
      if (stats.recentBasePrice !== null && stats.recentBasePrice > 0) {
        if (now / stats.recentBasePrice - 1 < RECENT_MIN_UP) continue;
      }
      const stakeSol = jump >= STRONG_JUMP ? STRONG_STAKE_SOL : BASE_STAKE_SOL;
      const target = BigInt(Math.round(stakeSol * LAMPORTS));
      const capped = (state.maxBuyLamports(mint) * CAP_HEADROOM_NUM) / CAP_HEADROOM_DEN;
      const amount = capped < target ? capped : target;
      if (amount < BigInt(Math.round(MIN_SIGNAL_SOL * LAMPORTS))) continue;
      signals.push({ mint, jump, amount });
    }
    // Strongest jump first; mint as a deterministic tie-break.
    signals.sort((a, b) => b.jump - a.jump || (a.mint < b.mint ? -1 : 1));
    for (const signal of signals) {
      if (orders.length >= maxOrders) break;
      if (committedMints() >= maxPositions) break;
      if (freeCash < signal.amount + txFee) continue;
      orders.push({
        side: 'buy',
        mint: signal.mint,
        quote_lamports: signal.amount,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      buysInFlight.set(signal.mint, { decidedSlot: slot, probe: false, peakGain: 0 });
      freeCash -= signal.amount + txFee;
    }

    // -- 3) guardrail probes: tiny round trips on calm, deep curves -------
    const distinctCommitted = new Set<string>([
      ...completedCoins,
      ...filledBuyCoins,
      ...buysInFlight.keys(),
    ]).size;
    if (
      distinctCommitted < PROBE_TARGET_COINS &&
      slot - lastProbeSlot >= PROBE_EVERY_SLOTS &&
      committedMints() < maxPositions - PROBE_RESERVE_SLOTS &&
      orders.length < maxOrders
    ) {
      // Deepest calm curve that traded this batch wins; depth is what makes
      // the probe's own price impact (and thus its cost) negligible.
      let best: { mint: string; depthSol: number } | null = null;
      for (const mint of touched) {
        if (state.positions.has(mint) || buysInFlight.has(mint)) continue;
        if (filledBuyCoins.has(mint)) continue; // must be a *new* distinct coin
        const curve = state.curves.get(mint);
        const tape = tapes.get(mint);
        if (!curve || !tape || curve.complete) continue;
        if (slot - tape.firstSlot < PROBE_MIN_WATCHED_SLOTS) continue;
        const depthSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (depthSol < PROBE_MIN_DEPTH_SOL) continue;
        const now = spotPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (now <= 0) continue;
        const stats = windowStats(tape, slot);
        if (!stats) continue;
        if (Math.abs(now / stats.basePrice - 1) > PROBE_MAX_MOVE) continue;
        if (!best || depthSol > best.depthSol) best = { mint, depthSol };
      }
      if (best) {
        const amount = BigInt(Math.round(PROBE_SOL * LAMPORTS));
        if (state.maxBuyLamports(best.mint) >= amount && freeCash >= amount + txFee) {
          orders.push({
            side: 'buy',
            mint: best.mint,
            quote_lamports: amount,
            max_slippage_bps: BUY_SLIPPAGE_BPS,
          });
          buysInFlight.set(best.mint, { decidedSlot: slot, probe: true, peakGain: 0 });
          lastProbeSlot = slot;
          freeCash -= amount + txFee;
        }
      }
    }

    return orders;
  },
});
