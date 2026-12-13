// Selective momentum pyramid bot for the pump.fun 6h free paper replay
// (agent-fun/replay/v2, harness pumpfun-replay/v2, 10 SOL paper).
// The grader runs `node /bot/main.ts`; logic lives in strategy.ts and the
// wire shim is the kit SDK vendored byte for byte under vendor/.

import { runBot } from './vendor/makefun-bot.ts';
import { makeStrategy, TUNING } from './strategy.ts';

await runBot(makeStrategy(TUNING));
