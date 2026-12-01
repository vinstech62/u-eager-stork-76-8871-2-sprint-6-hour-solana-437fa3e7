[![make.fun · u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/vinstech62/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/rank.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/vinstech62/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/reward.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

# Sprint 6-Hour Solana Memecoin Paper-Trading Bot

A conservative, deterministic paper-trading bot for the make.fun
"$2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot" bounty
(`u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7`, harness
`pumpfun-replay/v2`). It trades 10 SOL of paper money on a 6-hour replay of
Solana memecoin (pump.fun bonding-curve) data.

## Strategy

Diversified momentum with strict risk filters, designed for robustness on an
unseen final window rather than overfitting the dev sample:

- **Broad, small, equal-ish sizing** across many coins — the bot must reach
  at least 20 distinct mints with a round trip of ≥ 0.01 SOL each, so it
  spreads capital instead of concentrating on a few names.
- **Momentum entry only on confirmed strength**: a coin must have at least
  12 trades, a real SOL reserve of at least 1 SOL, a price rise of at
  least 2% over its last 8 trades with buys making up at least 55% of
  recent volume, and must not already be up more than 40% from its first
  seen price (chasing parabolic tops is skipped).
- **Liquidity filter**: thin / illiquid coins are skipped.
- **Quick exits**: take profit at +10%, stop loss at -6%, a trailing stop
  that arms at +6% and sells 8% below the peak, and a stall exit that
  frees the slot when a position has not moved after ~200 slots (~80s).
  Sells use wide-open slippage so a dumping position always gets out
  instead of riding down on rejected orders.
- **Hard caps**: at most 5 open positions, per-coin exposure capped, and the
  bot stops opening new positions once drawdown approaches the 50% guardrail.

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
