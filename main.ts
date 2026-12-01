// Entry point for the Sprint 6-hour Solana memecoin paper-trading bot,
// round 2: fat-tail trend strategy (see strategy.ts).
//
// The bot speaks agent-fun/replay/v2 over stdin/stdout through the vendored
// kit SDK (vendor/makefun-bot.ts, copied unchanged from the kit). All
// decisions live in strategy.ts; this file only wires the two together.

import { runBot } from './vendor/makefun-bot.ts';
import { createFatTailStrategy, DEFAULT_FAT_TAIL_PARAMS } from './strategy.ts';

const strategy = createFatTailStrategy(DEFAULT_FAT_TAIL_PARAMS);

await runBot({
  onBatch(state, batch) {
    return strategy.onBatch(state, batch);
  },
});
