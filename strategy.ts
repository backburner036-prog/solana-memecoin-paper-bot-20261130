// Hybrid launch sniper + pace probes for agent-fun/replay/v2 (pump.fun bonding curves).
//
// Two tiers, one goal: finish the 6-hour final window with at least 20 coins traded
// (the minimum bar) and a net PnL above zero.
//
// TIER 1 — CORE SNIPER. Buys a fresh launch in its first 3 slots only when the opening
// tape looks like a real launch, not a bundle dump:
//   * the creator bought between 0.2 and 2.0 SOL of their own coin (skin in the game,
//     but not a whale-sized stack waiting to dump),
//   * at most 2 distinct non-creator buyers piled in with it,
//   * the curve already holds 4-30 real SOL (traction, but early),
//   * the creator has not sold yet.
// One 0.02 SOL buy per coin, never more. Exit whole on +15% take-profit, -10% stop,
// 100 slots held, 100 slots without a trade, or the moment the creator sells.
//
// Why these filters (measured on the kit dev window, 1222 launches):
//   * momentum pilot: -9.39 SOL, 80 trips, DD 0.95 — hopeless.
//   * sniper with no filters: -0.49 SOL over 353 coins — the average launch loses.
//   * loosening the core (more buyers, smaller real SOL, bigger dev buys) trades more
//     coins but every marginal coin loses ~0.001 SOL: the average launch is a bad buy.
//   * the tight slice above is the only region found with a positive dev PnL
//     (+0.019 SOL, 8 coins, both 12h halves positive, DD 0.0006).
// The tight slice only trades ~2 coins per 6 hours, so on its own it would miss the
// 20-coin minimum bar in the final window. That is what tier 2 is for.
//
// TIER 2 — PACE PROBES. A guardrail, not a profit centre (same pattern as the
// momentum pilot's own probes): when the number of distinct coins traded lags the pace
// for 24 coins over 21600 seconds of block time, buy 0.012 SOL of the most liquid
// freshly-traded curve and sell it whole as soon as the buy lands. A probe round trip
// costs only the curve fees plus two tx fees (~0.0005 SOL) and guarantees the run ends
// with enough distinct coins for the minimum bar, whatever the final window's launches
// look like. Probes never touch a coin the core holds, has held, or already probed.
//
// Deterministic by construction: no clock, no randomness, no I/O. All decisions are a
// pure function of the batches fed in, iterated in batch/event order.

import { BPS, type BotState, type Batch, type OrderInput, type Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  // ---- core sniper ----
  /** Lamports per core buy (one buy per coin, ever). */
  stakeLamports: number;
  /** Smallest single buy worth paying the tx fee for. */
  minBuyLamports: number;
  /** Youngest / oldest age (slots since create) at which a core buy may be decided. */
  minAge: number;
  maxAge: number;
  /** Real SOL reserve window at decision time (lamports). */
  minRealSol: number;
  maxRealSol: number;
  /** Creator's own buys in the create slot: lamports window. */
  minDevBuy: number;
  maxDevBuy: number;
  /** Distinct non-creator buyers before entry, at most. */
  maxBuyers: number;
  /** Creator sold before entry: skip the coin. */
  skipDevSold: boolean;
  /** Slippage allowed on core buys (bps). */
  buySlippageBps: number;
  /** Exit when the position is worth this much over its cost (bps). */
  tpBps: number;
  /** Exit when it is worth this much under its cost (bps). */
  slBps: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  // ---- pace probes ----
  /** Distinct coins the run should reach (minimum bar is 20; 24 leaves margin). */
  targetCoins: number;
  /** Block-time seconds the target is paced over (the 6-hour final window). */
  paceSecs: number;
  /** Lamports per probe buy (above the 0.01 SOL round-trip bar, with margin). */
  probeLamports: number;
  /** Most probe round trips in flight at once. */
  maxProbes: number;
  /** Smallest real SOL reserve a probe curve must hold (so the 1% cap fits the buy). */
  minProbeRealSol: number;
}

export const DEFAULT_PARAMS: Params = {
  stakeLamports: 20_000_000,
  minBuyLamports: 5_000_000,
  minAge: 0,
  maxAge: 3,
  minRealSol: 4_000_000_000,
  maxRealSol: 30_000_000_000,
  minDevBuy: 200_000_000,
  maxDevBuy: 2_000_000_000,
  maxBuyers: 2,
  skipDevSold: true,
  buySlippageBps: 10_000,
  tpBps: 1500,
  slBps: 1000,
  maxHold: 100,
  exitOnDevSell: true,
  staleSlots: 100,
  targetCoins: 24,
  paceSecs: 21_600,
  probeLamports: 12_000_000,
  maxProbes: 1,
  minProbeRealSol: 2_000_000_000,
};

/** Curve fee on sells: protocol 95 bps + creator 30 bps. */
const FEE_BPS = 125n;

/** What selling `tokens` against (vq, vt) pays after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

interface Launch {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  devBuy: bigint;
  trades: number;
  buyers: Set<Pubkey>;
  devSold: boolean;
  lastTradeSlot: number;
  /** A core buy was sent (or the coin was ruled out for good). */
  done: boolean;
  complete: boolean;
}

interface CoreHeld {
  openedSlot: number;
  txPaid: bigint;
  devSoldAtOpen: boolean;
}

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Strategy {
  const P = params;
  const launches = new Map<Pubkey, Launch>();
  const held = new Map<Pubkey, CoreHeld>();
  /** Probe round trips in flight, by mint. */
  const probes = new Set<Pubkey>();
  /** Distinct mints with at least one filled buy of ours (core or probe). */
  const tradedCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  const launchOf = (mint: Pubkey, slot: number, creator: Pubkey): Launch => {
    let l = launches.get(mint);
    if (l === undefined) {
      l = {
        mint,
        createSlot: slot,
        creator,
        devBuy: 0n,
        trades: 0,
        buyers: new Set(),
        devSold: false,
        lastTradeSlot: slot,
        done: false,
        complete: false,
      };
      launches.set(mint, l);
    }
    return l;
  };

  return {
    onBatch(state, batch) {
      // ---- ingest this batch's events into the launch tape ----
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (e.block_time > lastTime!) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          launchOf(e.mint, e.slot, e.creator);
        } else if (e.event === 'TradeEvent') {
          const l = launches.get(e.mint);
          if (l === undefined) continue;
          const sol = BigInt(e.sol_amount);
          l.trades += 1;
          l.lastTradeSlot = e.slot;
          const isDev = e.user === l.creator;
          if (e.is_buy) {
            if (isDev && e.slot === l.createSlot) l.devBuy += sol;
            else if (!isDev) l.buyers.add(e.user);
          } else if (isDev) {
            l.devSold = true;
          }
        } else {
          const l = launches.get(e.mint);
          if (l !== undefined) {
            l.complete = true;
            l.done = true;
          }
        }
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) {
        marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
      }

      // ---- fills: learn what landed, drop what the replay closed ----
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          probes.delete(f.mint);
          continue;
        }
        if (f.status === 'filled') {
          tradedCoins.add(f.mint);
        }
        const h0 = held.get(f.mint);
        if (f.status !== 'rejected' && h0 !== undefined) h0.txPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && h0 === undefined && !probes.has(f.mint)) {
          // A core buy landed (probes are tracked separately).
          held.set(f.mint, {
            openedSlot: f.slot,
            txPaid: BigInt(f.tx_fee_lamports),
            devSoldAtOpen: launches.get(f.mint)?.devSold ?? false,
          });
        }
      }
      const hasPending = (mint: Pubkey, side: 'buy' | 'sell'): boolean => {
        for (const p of state.pending.values()) {
          if (p.order.mint === mint && p.order.side === side) return true;
        }
        return false;
      };
      for (const mint of [...probes]) {
        if (!state.positions.has(mint) && !hasPending(mint, 'buy')) probes.delete(mint);
      }
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !hasPending(mint, 'buy')) held.delete(mint);
      }

      // ---- exits: core positions first ----
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (probes.has(mint)) continue; // probe sells are handled below
        if (hasPending(mint, 'sell')) continue;
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: state.slot, txPaid: tx, devSoldAtOpen: launches.get(mint)?.devSold ?? false };
          held.set(mint, h);
        }
        let mk = marks.get(mint);
        if (mk === undefined) {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
        }
        const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        let exit = false;
        if (basis > 0n) {
          if (value * BPS >= basis * (BPS + BigInt(P.tpBps))) exit = true;
          if (value * BPS <= basis * (BPS - BigInt(P.slBps))) exit = true;
        }
        if (state.slot - h.openedSlot >= P.maxHold) exit = true;
        const l = launches.get(mint);
        if (l !== undefined) {
          if (P.exitOnDevSell && l.devSold && !h.devSoldAtOpen) exit = true;
          if (state.slot - l.lastTradeSlot >= P.staleSlots) exit = true;
        }
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (l !== undefined) l.done = true;
      }

      // ---- probe sells: dump the whole probe as soon as its buy has landed ----
      for (const mint of [...probes]) {
        if (orders.length >= cap) break;
        const pos = state.positions.get(mint);
        if (pos === undefined || hasPending(mint, 'sell')) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // ---- core entries ----
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      let open = state.committedPositionCount();
      const stake = BigInt(P.stakeLamports);
      const minBuy = BigInt(P.minBuyLamports);
      for (const l of launches.values()) {
        if (orders.length >= cap) break;
        if (l.done || l.complete) continue;
        const age = state.slot - l.createSlot;
        if (age > P.maxAge) {
          l.done = true;
          continue;
        }
        if (age < P.minAge) continue;
        if (open >= state.hello.caps.max_open_positions) continue;
        if (l.devSold && P.skipDevSold) {
          l.done = true;
          continue;
        }
        const curve = state.curves.get(l.mint);
        if (curve === undefined || curve.complete) continue;
        if (probes.has(l.mint) || held.has(l.mint) || hasPending(l.mint, 'buy')) continue;
        // Rug filter: creator skin, few early buyers, real traction.
        const rq = curve.real_quote_reserves;
        if (rq < BigInt(P.minRealSol) || rq > BigInt(P.maxRealSol)) continue;
        if (l.devBuy < BigInt(P.minDevBuy) || l.devBuy > BigInt(P.maxDevBuy)) continue;
        if (l.buyers.size > P.maxBuyers) continue;
        const maxBuy = state.maxBuyLamports(l.mint);
        const amount = stake < maxBuy ? stake : maxBuy;
        if (amount < minBuy || free < amount + tx) continue;
        orders.push({ side: 'buy', mint: l.mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
        free -= amount + tx;
        l.done = true;
        open += 1;
      }

      // ---- pace probes: only when the traded-coin count lags its pace ----
      if (probes.size < P.maxProbes && firstTime !== null && lastTime !== null) {
        const elapsed = Math.min(P.paceSecs, Math.max(0, lastTime - firstTime));
        const due = Math.ceil((P.targetCoins * elapsed) / P.paceSecs);
        if (tradedCoins.size < due) {
          const probeAmt = BigInt(P.probeLamports);
          for (const e of batch.events) {
            if (orders.length >= cap || probes.size >= P.maxProbes) break;
            if (e.event !== 'TradeEvent') continue;
            const mint = e.mint;
            if (held.has(mint) || probes.has(mint) || tradedCoins.has(mint)) continue;
            if (hasPending(mint, 'buy') || state.positions.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (curve.real_quote_reserves < BigInt(P.minProbeRealSol)) continue;
            if (state.maxBuyLamports(mint) < probeAmt) continue;
            if (open >= state.hello.caps.max_open_positions) break;
            if (free < probeAmt + tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: probeAmt, max_slippage_bps: 10_000 });
            probes.add(mint);
            free -= probeAmt + tx;
            open += 1;
          }
        }
      }

      return orders;
    },
  };
}
