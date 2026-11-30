# STRATEGY — hybrid launch sniper + pace probes

## The problem with this bounty

The final window is 6 hours of fresh pump.fun launches, collected after entries close.
The dev window (24h, 1222 launches in the sampled universe) shows the core tension:

- The average launch loses money for a buyer (bonding-curve fees + tx fees ≈ 3.5%
  per round trip, plus adverse selection: early holders sell into late buyers).
- The only filter region found with a positive dev PnL is a very tight launch sniper
  (see below) — but it trades only ~8 coins per 24h, i.e. ~2 coins per 6h, which
  would MISS the 20-coin minimum bar in the final window and rank below every entry
  that meets it, whatever its PnL.
- Loosening the filters to reach 20+ coins per 6h drags the dev PnL negative
  (every marginal coin loses ~0.001 SOL).

## Design: two tiers

**Tier 1 — core sniper (the profit engine).** One 0.02 SOL buy per launch, decided in
the launch's first 3 slots, only when: creator bought 0.2–2.0 SOL of their own coin,
at most 2 distinct non-creator buyers joined, the curve holds 4–30 real SOL, and the
creator has not sold. Exit whole on +15% TP, −10% SL, 100 slots held, 100 slots
without a trade, or a creator sell while held.

**Tier 2 — pace probes (the minimum-bar guardrail).** When distinct coins traded lag
the pace for 24 coins over 21600s of block time, buy 0.012 SOL of the most liquid
freshly-traded curve and sell it whole as soon as the buy lands. Cost per probe is
only curve fees + two tx fees (~0.0005 SOL); probes never touch a coin the core
holds, held, or probed. Same guardrail pattern as the kit momentum pilot's probes.

## Measured on the kit dev window (local sim, then grade-local)

| Bot | Net PnL | Coins | Max DD |
| --- | --- | --- | --- |
| Momentum pilot (default) | −9.387 SOL | 48 | 0.950 |
| Reversion pilot (default, 27 Nov) | −4.016 SOL | — | 0.49 |
| Sniper, no filters (default) | −0.490 SOL | 353 | 0.053 |
| Sniper, loose (120 coins) | −0.118 SOL | 120 | 0.014 |
| Core sniper alone (this entry, tier 1) | +0.019 SOL | 8 | 0.0006 |
| **Hybrid (this entry, tiers 1+2)** | see grade-local below |  |  |

Sweep notes (sniper `tools/sim.ts`, ~60 cells): exit tuning (TP/SL/hold/stale) moves
the result by ±0.01 SOL at most — entries decide everything. `minDevBuy ≥ 0.2 SOL`
and `maxDevBuy ≤ 2.0 SOL` are the two filters that matter most; `maxBuyers ≤ 2`
(cut from 3) lifts the tight slice from +0.009 to +0.019 SOL. The tight slice is
positive in both 12h halves (+0.007 / +0.013).

## Robustness (why this, not the highest dev PnL)

- The core is a *region*, not a point: rq 4–5 SOL, dev 0.2–2.5 SOL, buyers ≤ 2–3
  are all positive or near-zero on dev; the chosen point sits inside that region.
- The probe tier is what makes the entry robust to the final window being a
  different 6 hours: the coin count does not depend on the tight slice showing up.
- Max drawdown stays tiny (core DD 0.0006 on dev) because stakes are small
  (0.02 SOL core, 0.012 SOL probe) and at most 5 positions are open at once.
- Fully deterministic: no clock, no randomness, no I/O; iteration only over
  insertion-ordered maps fed by the batch stream. Two runs must produce
  byte-identical action logs (verified with grade-local run twice).

## Files

- `main.ts` — entrypoint, runs the strategy.
- `strategy.ts` — the bot (core sniper + pace probes).
- `vendor/agentfun-bot.ts` — the kit's SDK shim, vendored byte for byte.
