/**
 * Runs the finalizers of a run so that one that throws does not skip
 * the ones after it (review 24).
 *
 * A cleanup block that calls several finalizers in sequence stops at the
 * first that throws: a private home, a provider settings file or a tool
 * server after it then stays on disk or stays running. Every such block
 * calls `finalizeAll` or `finalizeAllAsync` instead. Each step runs
 * whatever the others did. After all of them ran, the first failure is
 * thrown, or an AggregateError when several failed.
 *
 * Retry: when an owner is given (the run's context) and a step failed,
 * the owner is marked. `finalizersPending(owner)` is then true, the
 * adapter's `cleanupRetryPending` reports it, and the launcher keeps its
 * exit backstop, which runs the cleanup once more when the process
 * exits. A later pass without a failure clears the mark. Finalizers are
 * therefore written to be safe to call twice.
 *
 * tests/run-finalizers-scan.test.ts refuses a new block that calls two
 * finalizers in sequence outside these functions.
 */
const PENDING = new WeakSet<object>();

/** Whether a finalizer of this owner failed in the last pass. */
export function finalizersPending(owner: object | undefined | null): boolean {
  return owner != null && PENDING.has(owner);
}

function settle(owner: object | undefined | null, failures: unknown[]): void {
  if (owner != null) {
    if (failures.length > 0) PENDING.add(owner); else PENDING.delete(owner);
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) {
    throw new AggregateError(failures, failures.map((failure) => failure instanceof Error ? failure.message : String(failure)).join("; "));
  }
}

/** Runs every step, in order; throws afterwards if any failed. */
export function finalizeAll(owner: object | undefined | null, steps: readonly (() => void)[]): void {
  const failures: unknown[] = [];
  for (const step of steps) {
    try { step(); } catch (error) { failures.push(error); }
  }
  settle(owner, failures);
}

/** Like `finalizeAll`, awaiting each step before the next. */
export async function finalizeAllAsync(owner: object | undefined | null, steps: readonly (() => unknown)[]): Promise<void> {
  const failures: unknown[] = [];
  for (const step of steps) {
    try { await step(); } catch (error) { failures.push(error); }
  }
  settle(owner, failures);
}
