/**
 * Removing what earlier runs left behind, kept off the start of an agent.
 * A sweep reads other runs' directories and can ask the session registry,
 * so its time grows with everything else on the machine.
 *
 * In a codemux command that starts an agent, a sweep waits until the agent
 * runs, and at the latest until codemux exits, so nothing stays longer than
 * the run that would have removed it first. Elsewhere it runs at once.
 */

const DELAY_MS = 2_000;

export interface Upkeep {
  /** Called once by a command that starts an agent, before it prepares one. */
  defer(onExit: (task: () => void) => void): void;
  run(task: () => void): void;
  /** Called when an agent is about to start. The timer keeps nothing alive. */
  schedule(delayMs?: number): void;
}

export function createUpkeep(): Upkeep {
  let waiting: (() => void)[] | null = null;
  const runWaiting = (): void => {
    for (const task of waiting?.splice(0) ?? []) {
      try { task(); } catch (error) {
        console.error(`codemux: could not remove what an earlier run left behind: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  };
  return {
    defer(onExit) {
      if (waiting !== null) return;
      waiting = [];
      onExit(runWaiting);
    },
    run(task) {
      if (waiting === null) task();
      else waiting.push(task);
    },
    schedule(delayMs = DELAY_MS) {
      if (waiting !== null) setTimeout(runWaiting, delayMs).unref();
    },
  };
}

const own = createUpkeep();
export const deferUpkeep = (): void => own.defer((task) => { process.on("exit", task); });
export const upkeep = own.run;
export const scheduleUpkeep = (): void => own.schedule();
