// Pump.fun 6h paper sprint entry: reserve-crossing momentum (see strategy.ts).
// The grader runs `node /bot/main.ts`; the SDK shim is vendored byte for byte from the kit.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
