[![make.fun · u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/vinstech62/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/rank.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/vinstech62/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/reward.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

# Sprint 6-Hour Solana Memecoin Paper-Trading Bot

A conservative, deterministic paper-trading bot for the make.fun
"$2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot" bounty
(`u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7`, harness
`pumpfun-replay/v2`). It trades 10 SOL of paper money on a 6-hour replay of
Solana memecoin (pump.fun bonding-curve) data.

## Strategy (round 2)

Selective early-momentum sniper with fast, capped exits. Round 2 tried two
new families first — fat-tail trend following (tight stop, no take-profit,
wide trailing) and dip-buy mean reversion on coins that had already run
+40% — and both measured worse on the real grader than this design, so the
round-2 candidate is this retuned sniper:

- **Selective entry only on confirmed strength**: a coin must have at least
  12 trades, a real SOL reserve of at least 0.5 SOL, a price rise of at
  least 2% over its last 8 trades with buys making up at least 55% of
  recent volume, and must not already be up more than 30% from its first
  seen price (coins that already exploded before the bot could buy them
  are skipped — that cap is the single most effective filter).
- **Small, equal-ish sizing** across many coins (0.10 SOL target, capped at
  1% of real reserve) — the bot must reach at least 20 distinct mints
  with a round trip of ≥ 0.01 SOL each.
- **Quick exits**: take profit at +12%, stop loss at -6%, a trailing stop
  that arms at +6% and sells 8% below the peak, and a stall exit that
  frees the slot when a position has not moved after 100 slots. Sells use
  wide-open slippage so a dumping position always gets out instead of
  riding down on rejected orders.
- **Hard caps**: at most 5 open positions, per-coin exposure capped, and the
  bot stops opening new positions once drawdown approaches the 50% guardrail.

Local grade (dev window, `--driver process`): net PnL -0.144 SOL over 97
round trips (win rate 13.4%) — the best dev number of round 2, but still
below holding cash, so the quality gate is NOT passed.

The bot is fully deterministic: no randomness, no wall-clock dependence —
two runs on the same replay produce byte-identical action logs.

## Run / grade

Requires Node 22. From the kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot /path/to/this-repo --driver process
node cli/makefun.mjs grade-local --kit . --bot /path/to/this-repo --driver process --stress
```

`main.ts` is the entrypoint at the repository root. Node standard library
only, plus the vendored kit SDK in `vendor/makefun-bot.ts`. No network access
at grading time, no secrets.
