// Entry point for the Sprint 6-hour Solana memecoin paper-trading bot,
// round 2 (v3): selective early-momentum sniper with fast, capped exits
// (see strategy.ts).
//
// The bot speaks agent-fun/replay/v2 over stdin/stdout through the vendored
// kit SDK (vendor/makefun-bot.ts, copied unchanged from the kit). All
// decisions live in strategy.ts; this file only wires the two together.

import { runBot } from './vendor/makefun-bot.ts';
import { createSniperStrategy, DEFAULT_SNIPER_PARAMS } from './strategy.ts';

const strategy = createSniperStrategy(DEFAULT_SNIPER_PARAMS);

await runBot({
  onBatch(state, batch) {
    return strategy.onBatch(state, batch);
  },
});
