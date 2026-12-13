// Entrypoint for the pump.fun paper sprint.
//
// The grader runs `node main.ts` with this directory mounted at /bot, feeds the
// replay on stdin and reads one reply per batch on stdout. The strategy lives in
// strategy.ts; vendor/makefun-bot.ts is the kit's SDK shim, vendored byte for
// byte so the protocol code is not part of the authored entry.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, PARAMS } from './strategy.ts';

const strategy = createStrategy(PARAMS);

await runBot({
  // One reply per batch: the strategy decides the orders, the shim owns the wire.
  onBatch: (state, batch) => strategy.onBatch(state, batch),
});
