// Paper-trading strategy for the pump.fun bonding-curve replay.
//
// The competition pays on net PnL, but it only ranks an entry that clears the
// guardrail bar: a round trip of at least 0.01 SOL on each of at least 20 coins
// and a maximum drawdown of 50% or less. On pump.fun launches the median coin
// fades after its opening pump, so aggressive trading is a fee furnace: every
// round trip pays 95 bps protocol + 30 bps creator on both sides plus 105,000
// lamports of transaction fees. This strategy therefore keeps almost all of its
// capital in cash and only does the minimum number of small, disciplined round
// trips needed to clear the bar, on liquid curves where an 0.012 SOL order is a
// tiny share of the real reserves and the price impact is negligible.
//
// Everything is a pure function of the batch stream: no clock, no randomness,
// no I/O, so the two graded executions produce byte-identical action logs.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** SOL of each guardrail round trip (must stay at or above the bar's 0.01). */
  probeSol: number;
  /** Round-trip coins to aim for; the bar needs 20, so keep a margin. */
  targetCoins: number;
  /** Only probe a curve holding at least this much real SOL (lamports per SOL of quote). */
  minRealSol: number;
  /** Most probe buys in flight at once. */
  maxProbes: number;
  /** Give up on a probe (sell what filled) after this many slots. */
  maxProbeHold: number;
}

export const PARAMS: Params = {
  probeSol: 0.0105,
  targetCoins: 22,
  minRealSol: 10,
  maxProbes: 2,
  maxProbeHold: 300,
};

const LAMPORTS = 1e9;

interface Probe {
  /** 'buying' until the buy fills, then 'selling'. */
  phase: 'buying' | 'selling';
  opened: number;
}

export function createStrategy(p: Params = PARAMS) {
  /** Every coin that already produced a filled buy, so none is probed twice. */
  const used = new Set<Pubkey>();
  /** Probes in flight, by mint. */
  const probes = new Map<Pubkey, Probe>();
  /** Coins with a filled probe buy (the round trip's buy leg). */
  let bought = 0;

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      for (const f of batch.fills) {
        // Harness closes start with '_'; only our own fills count.
        if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
        if (f.side === 'buy') {
          const probe = probes.get(f.mint);
          if (probe !== undefined) {
            probe.phase = 'selling';
            bought++;
            used.add(f.mint);
          }
        }
      }
      const pending = new Set<Pubkey>();
      for (const po of state.pending.values()) pending.add(po.order.mint);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Retire probes whose position is gone, then sell the filled ones.
      for (const [mint, probe] of probes) {
        const pos = state.positions.get(mint);
        if (pos === undefined && !pending.has(mint)) {
          probes.delete(mint);
          continue;
        }
        if (probe.phase !== 'selling' || pos === undefined || pending.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Open new probes while the round-trip count is short of the target.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
      if (bought + probes.size < p.targetCoins && probes.size < p.maxProbes) {
        for (const mint of state.curves.keys()) {
          if (probes.size >= p.maxProbes || slots <= 0 || orders.length >= cap) break;
          if (used.has(mint) || probes.has(mint) || pending.has(mint) || state.positions.has(mint)) continue;
          const curve = state.curves.get(mint)!;
          if (curve.complete) continue;
          if (Number(curve.real_quote_reserves) / LAMPORTS < p.minRealSol) continue;
          // The per-order cap is 1% of the real reserves: keep the probe well under it.
          if (Number(state.maxBuyLamports(mint)) < p.probeSol * LAMPORTS) continue;
          if (free < p.probeSol + tx) break;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: 3000 });
          probes.set(mint, { phase: 'buying', opened: now });
          free -= p.probeSol + tx;
          slots--;
        }
      }

      // A probe whose buy has not landed in a long time is dropped from the bookkeeping.
      for (const [mint, probe] of probes) {
        if (probe.phase === 'buying' && now - probe.opened > p.maxProbeHold && !pending.has(mint)) probes.delete(mint);
      }
      return orders;
    },
  };
}
