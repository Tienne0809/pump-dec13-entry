// Entry point for the pump.fun 6h free paper replay bot.
// The vendored shim owns the stdin/stdout wire protocol; this file only
// wires the strategy into it and stays in the loop until the harness
// sends its final message.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

const strategy = createStrategy();

await runBot({
  onHello(state) {
    strategy.onHello(state);
  },
  onBatch(state, batch) {
    return strategy.onBatch(state, batch);
  },
});
