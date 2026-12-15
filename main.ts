// Entry point: hand the chase5 strategy to the vendor stdin/stdout loop.
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
