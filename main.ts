// Entry point for the agent-fun/replay/v2 harness: `node main.ts`.
// The vendor shim owns the stdin/stdout wire; strategy.ts owns decisions.
import { runBot } from './vendor/makefun-bot.ts';
import { Chase6 } from './strategy.ts';

const strategy = new Chase6();

await runBot({
  onBatch(state, batch) {
    return strategy.onBatch(state, batch);
  },
});
