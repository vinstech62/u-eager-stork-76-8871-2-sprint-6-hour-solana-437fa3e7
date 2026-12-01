// Entry point for the Sprint 6-hour Solana memecoin paper-trading bot.
// Runs on Node 22 under the agent-fun/replay/v2 harness: reads batches on
// stdin, answers one reply per batch on stdout. Strategy lives in
// strategy.ts; the wire protocol lives in vendor/makefun-bot.ts (the kit's
// official SDK, copied unchanged).

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

const strategy = createStrategy(DEFAULT_PARAMS);

await runBot({
  onBatch(state, batch) {
    return strategy.onBatch(state, batch);
  },
});
