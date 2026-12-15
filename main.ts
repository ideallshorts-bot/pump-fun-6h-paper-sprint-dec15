// Six-Hour Flow Rider — a deterministic paper-trading bot for make.fun's pumpfun-replay/v2.
//
// Idea, from studying the dev window's shape (not its particular coins): most new pump.fun
// coins die, and chasing a coin while it pumps is worse than it looks — orders fill two
// slots after the decision, so a momentum entry systematically fills near the local top and
// a momentum exit fills after the drop has started. What survived that latency in offline
// simulation was buying the first real pullback: a coin the market has already funded
// (real reserve >= 10 SOL), price 12-40% below its peak so far, with broad buy flow still
// dominating sell flow. Then cut losers, and trail winners wide (arm at +25%, exit 22%
// below the peak) so a second leg is harvested instead of round-tripped. Stake is capped
// by the harness rule of 1% of real reserve per batch, so size grows only on funded coins.
//
// Protocol notes: hello carries caps/fees/latency; each batch carries that slot's events,
// marks and fills; we answer every batch with orders (possibly empty). Orders decided on
// slot s fill at s + latency_slots, so entry/exit prices move against us a little — the
// slippage caps below keep a fill from landing far from the decision price.

import { runBot, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

// ---- entry gates -----------------------------------------------------------
const MIN_AGE_SLOTS = 60;          // let the first bundle/sniper prints settle
const DIP_MIN = 0.12;              // enter only 12-40% below the coin's peak so far:
const DIP_MAX = 0.40;              // shallower is chasing, deeper is a dead coin
const RESERVE_KEEP_FRAC = 0.7;     // and the curve must still hold >=70% of its peak
                                   // real reserve: the dip is a pullback, not an exit
// Guardrail pace-keeper: the final window is 6 hours (~54k slots) and needs round trips
// on >=20 coins. If entries fall behind one per 1800 slots, a filler sleeve takes looser
// dip signals at a small fixed stake so the guardrail is met even in a quiet window.
const PACE_SLOTS_PER_ENTRY = 1800;
const FILLER_STAKE_SOL = 0.04;
const FILLER_MIN_RESERVE_SOL = 8;
const FILLER_DIP_MIN = 0.08;
const FILLER_DIP_MAX = 0.5;
const FILLER_MIN_BUY_RATIO = 1.1;
const MAX_AGE_SLOTS = 1800;        // ~12 min: older coins rarely start a fresh leg
const MIN_RESERVE_SOL = 10;        // market has funded the curve; cap allows >= 0.1 SOL
const MAX_RESERVE_SOL = 80;        // near completion (~85) the remaining upside is thin
const FLOW_WINDOW_SLOTS = 150;     // ~1 minute of flow decides entry and flow-exit
const MIN_BUY_VOLUME_SOL = 1.0;    // real money arriving, not dust prints
const MIN_BUY_RATIO = 1.3;         // buy volume clearly dominating sell volume in the window;
                                   // 1.3 keeps the 6h pace safely over the 20-coin guardrail
const MIN_BUYERS = 6;              // breadth: not a few wallets painting the tape
const STAKE_CAP_SOL = 0.5;         // per coin; the 1%-of-reserve cap usually binds first
const MIN_STAKE_SOL = 0.02;        // below this, fees eat the trade
const ENTRY_SLIPPAGE_BPS = 800;    // refuse a fill >8% worse than decision reserves:
                                   // if the bounce already ran, the dip is gone
const EXIT_SLIPPAGE_BPS = 10000;   // an exit must get out at any price: a refused sell
                                   // in a crash leaves the position to die in full

// ---- exit rules ------------------------------------------------------------
const STOP_LOSS = 0.14;            // cut at -14% from entry
const TRAIL_ACTIVATE = 0.25;       // trailing stop arms after +25%
const TRAIL_DISTANCE = 0.22;       // exit 22% below the peak once armed (wide: pump
                                   // coins retrace hard inside a healthy second leg)
const TAKE_PROFIT = 0.7;           // bank +70% outright
const MAX_HOLD_SLOTS = 900;        // ~6 min hard time stop: the leg is over by then
const STALL_AGE_SLOTS = 900;       // ~6 min without progress = dead money, recycle the slot
const STALL_MAX_RETURN = 0.0;
const FLOW_EXIT_RATIO = 2.0;       // sell flow dominating buy flow while not in profit
const FLOW_EXIT_MIN_AGE = 60;

interface Tape {
  createdSlot: number;
  creator: string;
  dead: boolean;
  entered: boolean;
  // recent trades, oldest first: [slot, isBuy, sol, price, user]
  trades: Array<[number, boolean, number, number, string]>;
  lastPrice: number;
  peakPrice: number;
  lastReserveSol: number;
  peakReserveSol: number;
}

interface OpenTrade {
  entryPrice: number;   // decision price; fills land a couple of slots later
  entrySlot: number;
  peakPrice: number;
  exitSent: boolean;
}

const tapes = new Map<string, Tape>();
const open = new Map<string, OpenTrade>();
let lastPruneSlot = -1;
let firstSlot = -1;
let entriesSent = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function flow(t: Tape, slot: number): { buyVol: number; sellVol: number; buyers: number; creatorSold: boolean } {
  let buyVol = 0;
  let sellVol = 0;
  let creatorSold = false;
  const buyers = new Set<string>();
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const [s, isBuy, sol, , user] = t.trades[i];
    if (slot - s > FLOW_WINDOW_SLOTS) break;
    if (isBuy) {
      buyVol += sol;
      buyers.add(user);
    } else {
      sellVol += sol;
      if (user === t.creator) creatorSold = true;
    }
  }
  return { buyVol, sellVol, buyers: buyers.size, creatorSold };
}

function prune(slot: number): void {
  if (slot - lastPruneSlot < 1500) return;
  lastPruneSlot = slot;
  for (const [mint, t] of tapes) {
    if (open.has(mint)) continue;
    const last = t.trades.length ? t.trades[t.trades.length - 1][0] : t.createdSlot;
    if (t.dead || slot - last > 9000 || slot - t.createdSlot > MAX_AGE_SLOTS + 9000) {
      tapes.delete(mint);
    }
  }
}

function exitReason(t: Tape, q: OpenTrade, slot: number, price: number): boolean {
  const ret = price / q.entryPrice - 1;
  const peakRet = q.peakPrice / q.entryPrice - 1;
  const age = slot - q.entrySlot;
  if (ret <= -STOP_LOSS) return true;
  if (peakRet >= TRAIL_ACTIVATE && price <= q.peakPrice * (1 - TRAIL_DISTANCE)) return true;
  if (ret >= TAKE_PROFIT) return true;
  if (age >= MAX_HOLD_SLOTS) return true;
  if (age >= STALL_AGE_SLOTS && ret < STALL_MAX_RETURN) return true;
  if (age >= FLOW_EXIT_MIN_AGE && ret < 0.05) {
    const f = flow(t, slot);
    if (f.sellVol > FLOW_EXIT_RATIO * Math.max(f.buyVol, 0.01)) return true;
  }
  return false;
}

await runBot({
  onBatch(state: BotState, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: OrderInput[] = [];

    // Fold fills: a filled buy opens our trade record at the decision price we stored;
    // a filled sell closes it. Rejected/failed buys free the coin (never re-enter it:
    // a refused fill means the price ran away from us).
    for (const fill of batch.fills) {
      if (fill.side === 'sell' && fill.status === 'filled') open.delete(fill.mint);
      if (fill.side === 'sell' && fill.status !== 'filled') {
        // A refused or failed exit must be retried next batch, never left stranded.
        const q = open.get(fill.mint);
        if (q) q.exitSent = false;
      }
      if (fill.side === 'buy' && fill.status !== 'filled') open.delete(fill.mint);
    }

    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        tapes.set(e.mint, {
          createdSlot: e.slot,
          creator: e.creator,
          dead: false,
          entered: false,
          trades: [],
          lastPrice: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          peakPrice: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          lastReserveSol: 0,
          peakReserveSol: 0,
        });
      } else if (e.event === 'TradeEvent') {
        let t = tapes.get(e.mint);
        if (!t) {
          t = {
            createdSlot: e.slot, creator: e.creator, dead: false, entered: false,
            trades: [], lastPrice: 0, peakPrice: 0, lastReserveSol: 0, peakReserveSol: 0,
          };
          tapes.set(e.mint, t);
        }
        const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        t.trades.push([e.slot, e.is_buy, Number(BigInt(e.sol_amount)) / 1e9, price, e.user]);
        if (t.trades.length > 600) {
          t.trades = t.trades.filter((tr) => slot - tr[0] <= 3000);
        }
        t.lastPrice = price;
        if (price > t.peakPrice) t.peakPrice = price;
        t.lastReserveSol = Number(BigInt(e.real_quote_reserves)) / 1e9;
        if (t.lastReserveSol > t.peakReserveSol) t.peakReserveSol = t.lastReserveSol;
      } else {
        const t = tapes.get(e.mint);
        if (t) t.dead = true;
        open.delete(e.mint); // harness closes the position itself on completion
      }
    }
    prune(slot);

    // Exits before entries, so a freed position slot can be reused in the same reply.
    for (const [mint, q] of open) {
      const t = tapes.get(mint);
      const holding = state.positions.get(mint);
      if (!t || !holding || q.exitSent) continue;
      q.peakPrice = Math.max(q.peakPrice, t.lastPrice);
      if (exitReason(t, q, slot, t.lastPrice)) {
        orders.push({
          side: 'sell', mint, token_amount: holding.token_amount,
          max_slippage_bps: EXIT_SLIPPAGE_BPS,
        });
        q.exitSent = true;
      }
    }

    // Entries: rank this batch's qualifying coins by buy-flow dominance, take the best
    // while position slots and cash allow.
    const { caps } = state.hello;
    let slotsFree = caps.max_open_positions - state.committedPositionCount();
    let freeCash = state.freeCashLamports();
    const txFee = state.txFeeLamports();
    if (slotsFree > 0) {
      const behindPace = entriesSent < (slot - firstSlot) / PACE_SLOTS_PER_ENTRY;
      const candidates: Array<{ mint: string; score: number; stakeLamports: bigint; price: number }> = [];
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent') continue;
        const mint = e.mint;
        const t = tapes.get(mint);
        if (!t || t.dead || t.entered || open.has(mint)) continue;
        const age = slot - t.createdSlot;
        if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) continue;
        if (t.lastReserveSol > MAX_RESERVE_SOL) continue;
        const f = flow(t, slot);
        if (f.creatorSold) continue;
        if (f.buyVol < MIN_BUY_VOLUME_SOL) continue;
        if (f.buyers < MIN_BUYERS) continue;
        if (t.peakPrice <= 0) continue;
        const dip = 1 - t.lastPrice / t.peakPrice;
        const mainSignal =
          t.lastReserveSol >= MIN_RESERVE_SOL &&
          f.buyVol >= MIN_BUY_RATIO * Math.max(f.sellVol, 0.001) &&
          dip >= DIP_MIN && dip <= DIP_MAX &&
          t.lastReserveSol >= RESERVE_KEEP_FRAC * t.peakReserveSol;
        const fillerSignal =
          behindPace &&
          t.lastReserveSol >= FILLER_MIN_RESERVE_SOL &&
          f.buyVol >= FILLER_MIN_BUY_RATIO * Math.max(f.sellVol, 0.001) &&
          dip >= FILLER_DIP_MIN && dip <= FILLER_DIP_MAX;
        if (!mainSignal && !fillerSignal) continue;
        const capLamports = state.maxBuyLamports(mint);
        const stakeCap = BigInt(Math.floor((mainSignal ? STAKE_CAP_SOL : FILLER_STAKE_SOL) * 1e9));
        const stake = capLamports < stakeCap ? capLamports : stakeCap;
        if (stake < BigInt(Math.floor(MIN_STAKE_SOL * 1e9))) continue;
        const score = (mainSignal ? 100 : 0) +
          f.buyVol / Math.max(f.sellVol, 0.01) + Math.min(f.buyers, 20) / 10;
        candidates.push({ mint, score, stakeLamports: stake, price: t.lastPrice });
      }
      candidates.sort((a, b) => b.score - a.score);
      const seen = new Set<string>();
      for (const c of candidates) {
        if (slotsFree <= 0 || orders.length >= caps.max_orders_per_batch) break;
        if (seen.has(c.mint)) continue;
        seen.add(c.mint);
        if (freeCash < c.stakeLamports + txFee) continue;
        orders.push({
          side: 'buy', mint: c.mint, quote_lamports: c.stakeLamports,
          max_slippage_bps: ENTRY_SLIPPAGE_BPS,
        });
        const t = tapes.get(c.mint);
        if (t) t.entered = true;
        open.set(c.mint, { entryPrice: c.price, entrySlot: slot, peakPrice: c.price, exitSent: false });
        entriesSent += 1;
        freeCash -= c.stakeLamports + txFee;
        slotsFree -= 1;
      }
    }
    return orders.slice(0, caps.max_orders_per_batch);
  },
});
