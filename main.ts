// Entry point: hand the strategy to the vendored replay shim, which owns
// the stdin/stdout wire loop for the whole run.
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
