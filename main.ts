// Thin entry: the vendored kit owns the wire, strategy.ts owns the decisions.
import { runBot } from './vendor/makefun-bot.ts';
import { Ladder } from './strategy.ts';

const ladder = new Ladder();

await runBot({
  onBatch(state, batch) {
    return ladder.onBatch(state, batch);
  },
});
