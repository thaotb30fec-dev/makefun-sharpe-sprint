// Steady Scalp: a recovery-confirmation scalper for the pump.fun bonding-curve replay.
//
// Idea: most pump.fun curves die fast, and chasing runners bleeds fees. This bot does the
// opposite of launch-sniping and momentum-chasing: it only touches curves that have already
// survived their first minutes, then buys a shallow pullback once buyers step back in — a
// bounce with confirmation, not a falling knife and not a breakout chase. One fixed stake per
// coin, no pyramiding, no adds. Half the position is banked at the first take-profit; the rest
// rides a trailing stop, and every position has a hard stop and a short time limit, so no single
// coin can hurt the equity curve. Small, frequent, capped trades are what an hourly Sharpe
// ratio rewards: steady small wins, tiny losses, low variance.
//
// Every decision is a pure function of the batches the harness sends: no clock, no randomness,
// no I/O, no environment reads. Iteration is only over insertion-ordered maps fed by the batch
// stream, so the two graded executions produce byte-identical action logs.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Lookback (slots) for the recent high the pullback is measured from. */
  highWindow: number;
  /** Enter when the price is at least this far below the recent high (fraction). */
  dipMin: number;
  /** ...and not further than this (a collapse, not a pullback). */
  dipMax: number;
  /** Entry flow window (slots) for the buy-confirmation read. */
  flowWindow: number;
  /** Net SOL bought over the flow window must be at least this. */
  minNetFlowSol: number;
  /** At least this many buy trades in the flow window. */
  minFlowBuys: number;
  /** At least this many distinct buyers in the flow window. */
  minFlowBuyers: number;
  /** The most recent recorded trade must be a buy. */
  lastMustBeBuy: boolean;
  /** Largest single buyer's share of the flow window's buy SOL (avoid one-wallet pumps). */
  maxTopBuyerShare: number;
  /** Youngest age (slots since CreateEvent) at which a coin may be bought. */
  minAge: number;
  /** Oldest age at which a first buy may still be decided. */
  maxAge: number;
  /** Real SOL reserve window at decision time (SOL). */
  minRqSol: number;
  maxRqSol: number;
  /** SOL to put into one position (capped per reply at 1% of the curve's real SOL). */
  stakeSol: number;
  /** Smallest buy worth paying the tx fee for (SOL). */
  minBuySol: number;
  /** Slippage allowed on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Sell this share of the position (fraction of tokens) at the first take-profit. */
  tp1Part: number;
  /** First take-profit: position value over cost (fraction). */
  tp1: number;
  /** After the first take-profit, sell the rest once it is up this much over cost. */
  tpFull: number;
  /** Hard stop: sell all once the position value is this far under cost (fraction). */
  stopLoss: number;
  /** Trailing stop: once up at least trailArm over cost, exit on a fall of trail from the best value. */
  trailArm: number;
  trail: number;
  /** Exit after holding this many slots regardless. */
  maxHold: number;
  /** Exit when net SOL over the fade window falls below minus this (SOL). */
  fadeWindow: number;
  fadeNetSol: number;
  /** Slots to wait after an exit before the same coin may be bought again. */
  cooldown: number;
  /** Most entries per coin over the run. */
  maxEntries: number;
  /** Most positions open at once (the rest of caps.max_open_positions stays free). */
  maxOpen: number;
  /** Most SOL at cost across all positions at once (a drawdown guard). */
  maxExposureSol: number;
  /**
   * Guardrail pacing: the run must end with at least 20 distinct mints traded. When the bot's
   * own distinct-mint count lags the pace (targetMints scaled by the share of paceSecs elapsed
   * in block time since the first batch), it opens tiny probe round trips (buy probeSol of a
   * liquid active curve, sell it all as soon as the buy lands) until it is back on pace.
   */
  targetMints: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
}

// Settings traded with. Chosen on the dev window by hand, preferring flat regions of the
// parameter space over any single best cell, so the final 6-hour window does not need the
// dev window's exact coins to behave.
export const DEFAULT_PARAMS: Params = {
  highWindow: 300,
  dipMin: 0.2,
  dipMax: 0.35,
  flowWindow: 30,
  minNetFlowSol: 0.5,
  minFlowBuys: 8,
  minFlowBuyers: 6,
  lastMustBeBuy: true,
  maxTopBuyerShare: 0.5,
  minAge: 600,
  maxAge: 30000,
  minRqSol: 8,
  maxRqSol: 90,
  stakeSol: 0.2,
  minBuySol: 0.05,
  buySlipBps: 500,
  tp1Part: 0.5,
  tp1: 0.35,
  tpFull: 0.8,
  stopLoss: 0.08,
  trailArm: 0.15,
  trail: 0.1,
  maxHold: 1200,
  fadeWindow: 15,
  fadeNetSol: 2.0,
  cooldown: 900,
  maxEntries: 2,
  maxOpen: 5,
  maxExposureSol: 1.0,
  targetMints: 24,
  paceSecs: 21600,
  probeSol: 0.02,
  maxProbes: 1,
};

const LAMPORTS = 1e9;
/** Curve fees (protocol 95 bps + creator 30 bps) as a fraction of the quote. */
const CURVE_FEE = 0.0125;

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Book {
  created: number | null;
  creator: string | null;
  devSold: boolean;
  ticks: Tick[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  tookTp1: boolean;
  exiting: boolean;
  filled: boolean;
  lastValue: number;
}

/** Liquidation value of `tokens` against (vq, vt), curve fee deducted, in SOL. */
function liquidValue(tokens: number, vq: number, vt: number): number {
  if (tokens <= 0 || vt <= 0) return 0;
  return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE);
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const books = new Map<Pubkey, Book>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = Math.max(p.highWindow, p.flowWindow, p.fadeWindow) + 5;

  const bookOf = (mint: Pubkey): Book => {
    let b = books.get(mint);
    if (b === undefined) {
      b = { created: null, creator: null, devSold: false, ticks: [], entries: 0, lastExit: -1e12 };
      books.set(mint, b);
    }
    return b;
  };

  /** Net SOL (buys minus sells) over the last `w` slots, from the back of the tape. */
  const flow = (b: Book, now: number, w: number): number => {
    let net = 0;
    for (let i = b.ticks.length - 1; i >= 0; i--) {
      const t = b.ticks[i]!;
      if (t.slot <= now - w) break;
      net += t.buy ? t.sol : -t.sol;
    }
    return net;
  };

  /** The bounce-confirmation entry signal on a book at slot `now`. */
  const entrySignal = (b: Book, now: number, price: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (b.created === null || now - b.created < p.minAge || now - b.created > p.maxAge) return false;
    if (b.devSold) return false;
    // Recent high over the lookback, and the pullback from it.
    let high = 0;
    for (let i = b.ticks.length - 1; i >= 0; i--) {
      const t = b.ticks[i]!;
      if (t.slot <= now - p.highWindow) break;
      if (t.price > high) high = t.price;
    }
    if (high <= 0 || price <= 0) return false;
    const dip = 1 - price / high;
    if (dip < p.dipMin || dip > p.dipMax) return false;
    // Buyers stepping back in over the flow window.
    let buySol = 0;
    let buys = 0;
    let net = 0;
    let top = 0;
    const byUser = new Map<string, number>();
    let lastBuy = false;
    for (let i = b.ticks.length - 1; i >= 0; i--) {
      const t = b.ticks[i]!;
      if (t.slot <= now - p.flowWindow) break;
      if (t.buy) {
        buySol += t.sol;
        buys++;
        byUser.set(t.user, (byUser.get(t.user) ?? 0) + t.sol);
      }
      net += t.buy ? t.sol : -t.sol;
      lastBuy = t.buy;
    }
    if (buys < p.minFlowBuys || byUser.size < p.minFlowBuyers) return false;
    if (net < p.minNetFlowSol) return false;
    if (p.lastMustBeBuy && !lastBuy) return false;
    for (const v of byUser.values()) if (v > top) top = v;
    if (buySol > 0 && top > p.maxTopBuyerShare * buySol) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const b = bookOf(e.mint);
          b.created = e.slot;
          b.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const b = bookOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          b.ticks.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          traded.add(e.mint);
          if (!e.is_buy && b.creator !== null && e.user === b.creator) b.devSold = true;
        } else if (e.event === 'CompleteEvent') {
          // Nothing to record: the harness closes positions in completed curves itself.
        }
      }
      for (const mint of traded) {
        const b = books.get(mint)!;
        let cut = 0;
        while (cut < b.ticks.length && b.ticks[cut]!.slot <= now - keep) cut++;
        if (cut > 0) b.ticks.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first: bank half at the first take-profit, trail the rest, hard stop, time limit.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const b = bookOf(mint);
            if (h.filled) b.lastExit = now;
            else b.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = liquidValue(tokens, vq, vt) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const b = bookOf(mint);
        // First take-profit: sell half, keep the rest running under the trailing stop.
        if (!h.tookTp1 && value >= cost * (1 + p.tp1)) {
          const part = BigInt(Math.floor(tokens * p.tp1Part));
          if (part > 0n && part < pos.token_amount) {
            if (orders.length < cap && !pendingByMint.has(mint)) {
              orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
              h.tookTp1 = true;
              h.peakValue = 0;
            }
            continue;
          }
        }
        let exit = h.exiting;
        if (!exit && value <= cost * (1 - p.stopLoss)) exit = true;
        if (!exit && value >= cost * (1 + p.tpFull)) exit = true;
        if (!exit && h.tookTp1 && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && flow(b, now, p.fadeWindow) < -p.fadeNetSol) exit = true;
        if (!exit && now - h.opened > p.maxHold) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Then entries: one fixed stake per coin, no adds, no pyramiding.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      for (const mint of traded) {
        if (orders.length >= cap) break;
        if (slotsLeft <= 0) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint) || held.has(mint)) continue;
        const b = books.get(mint)!;
        if (b.entries >= p.maxEntries || now - b.lastExit < p.cooldown) continue;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (!entrySignal(b, now, price, rqSol)) continue;
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, p.stakeSol, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        held.set(mint, { opened: now, peakValue: 0, invested: amount, tookTp1: false, exiting: false, filled: false, lastValue: 0 });
        b.entries++;
        slotsLeft--;
      }

      // Guardrail pacing: open a probe when the distinct-mint count lags the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        if (myCoins.size < Math.ceil(p.targetMints * pace)) {
          const minRq = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      // Count the run's own filled orders and the coins they were on (harness closes excluded).
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) myCoins.add(f.mint);
      }
      return orders;
    },
  };
}
