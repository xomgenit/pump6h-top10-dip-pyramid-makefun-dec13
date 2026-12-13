// pump6h-top10-dip-pyramid: entry point for the make.fun pump.fun paper replay.
// The grader runs `node /bot/main.ts` (Node 22 strips types; no build, no install).
// Decisions live in strategy.ts; vendor/makefun-bot.ts is the kit SDK shim,
// vendored byte for byte, owning the agent-fun/replay/v2 wire protocol.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, PARAMS } from './strategy.ts';

// One strategy instance for the whole replay window; all state (tapes,
// positions, probes) lives inside it and advances batch by batch.
const strategy = createStrategy(PARAMS);

await runBot(strategy);

// Finisher note: entrypoint stays a thin wrapper on purpose. All sizing
// decisions live in strategy.ts so the replay harness grades one pure
// decision function, and this file only wires inputs to outputs.
