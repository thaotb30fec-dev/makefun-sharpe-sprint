// Steady Scalp: a recovery-confirmation scalper for the pump.fun Sharpe sprint.
// The grader runs `node /bot/main.ts`; the strategy lives in strategy.ts and the SDK shim is
// the kit's sdk/ts/makefun-bot.ts, vendored byte for byte.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

const bot = createStrategy(DEFAULT_PARAMS);

await runBot({
  ...bot,
  onDone(state, done) {
    // Diagnostics only, on stderr: stdout carries replies alone.
    console.error(
      `done: ${done.reason} batches=${state.seq + 1} cash=${state.cash} positions=${state.positions.size} curves=${state.curves.size}`,
    );
  },
});
