// Imported first by tests/setup.ts: many fakes ignore SIGTERM on purpose, and
// the time to SIGKILL is fixed when src/process-runner-exit.ts loads.
(globalThis as { __codemuxTestKillDelayMs?: number }).__codemuxTestKillDelayMs = 2_000;
