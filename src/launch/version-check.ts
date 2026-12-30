// The version check of a harness whose version is not stored yet, made
// beside its first run. A version command took 0.02 to 1.7 s on an idle Mac
// and over a minute on a loaded one, and most of its answers change nothing.
import type { RunContext } from "../run-context.js";

/** What a check beside the agent found: the version, and why the run must
 * end when that version is one codemux refuses. */
export interface BesideAnswer { version: string | null; refusal: string | null }

export interface VersionCheck {
  /** Handed to the launch gate, which calls it with the check it started. */
  beside: (answer: Promise<BesideAnswer>) => void;
  /** The reason to end the run, once it is known; never settles without one
   * of the two answers. */
  refusal: Promise<string | null>;
  /** Gives the run's context the version when it arrives: reading the
   * result can depend on it. */
  fill(context: RunContext): void;
  /** Whether the gate started a check beside the agent. */
  asked(): boolean;
  /** After the run: the line that says no version was read, or null. */
  unread(agent: string): string | null;
}

export function startVersionCheck(): VersionCheck {
  let settle: (refusal: string | null) => void = () => {};
  const refusal = new Promise<string | null>((resolve) => { settle = resolve; });
  const contexts: RunContext[] = [];
  let known: string | null = null;
  let asked = false;
  return {
    refusal,
    fill: (context) => {
      contexts.push(context);
      // The answer can come before the launch has made its context.
      if (known !== null) context.harnessVersion = known;
    },
    asked: () => asked,
    unread: (agent) => !asked || known !== null ? null
      : `Warning: codemux could not read the ${agent} version during this run, so it did not check that it supports that version.`,
    beside: (answer) => void (asked = true, answer).then(({ version, refusal }) => {
      known = version;
      if (version !== null) for (const context of contexts) context.harnessVersion = version;
      settle(refusal);
    }),
  };
}
