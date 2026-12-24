/**
 * When a Kimi session's next scheduled cron task fires, computed from
 * outside the process.
 *
 * Print mode waits for the next cron fire before it exits (kimi-code
 * run-v2-print.ts applyPrintBackgroundPolicy asks
 * cronService.getNextFireTime()). `kimi acp` reports no such time, but
 * everything the service computes it from is on disk or in the
 * environment:
 * - the tasks: the main agent's wire log records `cron.add` (the task:
 *   id, cron, createdAt, recurring), `cron.delete` (ids), `cron.cursor`
 *   (id, lastFiredAt) and `forked`, which clears them (cronService.ts,
 *   the durable transition);
 * - the schedule: a five-field expression in local time, minute hour
 *   day-of-month month day-of-week, with lists, ranges and steps
 *   (cron-expr.ts);
 * - the jitter: a fixed fraction of the task id, no random source
 *   (jitter.ts), switched off by KIMI_CRON_NO_JITTER=1.
 * The functions below are that code's rules, read from the Kimi 2.10.0
 * bundle on 2026-12-13. KIMI_CRON_CLOCK (a test clock) is not reproduced:
 * a run that sets it is waited on by the system clock.
 */

export interface KimiCronTask { id: string; cron: string; createdAt: number; recurring?: boolean; lastFiredAt?: number }

interface Parsed {
  minutes: Set<number>; hours: Set<number>; daysOfMonth: Set<number>; months: Set<number>; daysOfWeek: Set<number>;
  domWildcard: boolean; dowWildcard: boolean;
}

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
/** The search bound of computeNextCronRun: 1,830 days of minutes. */
const SEARCH_MINUTES = 2_635_200;
const SEARCH_ITERATIONS = 10_000_000;
const RECURRING_MAX_FRACTION = 0.1;
const RECURRING_MAX_MS = 900_000;
const ONE_SHOT_MAX_MS = 90_000;

function field(text: string, min: number, max: number): Set<number> {
  const out = new Set<number>();
  const int = (raw: string): number => {
    if (!/^\d+$/.test(raw)) throw new Error("not a number");
    return Number.parseInt(raw, 10);
  };
  for (const term of text.split(",")) {
    if (term === "") throw new Error("empty term");
    const slash = term.indexOf("/");
    const range = slash === -1 ? term : term.slice(0, slash);
    const step = slash === -1 ? 1 : int(term.slice(slash + 1));
    if (step <= 0 || range === "") throw new Error("bad step");
    let lo: number, hi: number;
    if (range === "*") { lo = min; hi = max; }
    else {
      const dash = range.indexOf("-");
      if (dash === -1) {
        const single = int(range);
        if (single < min || single > max) throw new Error("out of range");
        if (slash === -1) { out.add(single); continue; }
        lo = single; hi = max;
      } else {
        lo = int(range.slice(0, dash)); hi = int(range.slice(dash + 1));
        if (lo < min || hi > max || lo > hi) throw new Error("out of range");
      }
    }
    for (let value = lo; value <= hi; value += step) out.add(value);
  }
  if (out.size === 0) throw new Error("no values");
  return out;
}

/** The parsed expression; throws on one Kimi's parser refuses. */
export function parseKimiCron(expression: string): Parsed {
  const fields = expression.trim().split(/\s+/);
  if (expression.trim() === "" || fields.length !== 5) throw new Error("a cron expression has five fields");
  const [minute, hour, dom, month, dow] = fields as [string, string, string, string, string];
  const daysOfWeek = new Set<number>();
  for (const value of field(dow, 0, 7)) daysOfWeek.add(value === 7 ? 0 : value);
  return { minutes: field(minute, 0, 59), hours: field(hour, 0, 23), daysOfMonth: field(dom, 1, 31), months: field(month, 1, 12),
    daysOfWeek, domWildcard: dom === "*", dowWildcard: dow === "*" };
}

function dayMatches(parsed: Parsed, date: Date): boolean {
  const dom = parsed.daysOfMonth.has(date.getDate()), dow = parsed.daysOfWeek.has(date.getDay());
  if (parsed.domWildcard && parsed.dowWildcard) return true;
  if (parsed.domWildcard) return dow;
  if (parsed.dowWildcard) return dom;
  return dom || dow;
}

/** The first matching minute after `fromMs`, in local time, or null when none falls inside the search bound. */
export function nextKimiCronRun(parsed: Parsed, fromMs: number): number | null {
  const start = new Date(fromMs);
  start.setSeconds(0, 0);
  const date = new Date(start.getTime() + MINUTE_MS);
  const deadline = fromMs + SEARCH_MINUTES * MINUTE_MS;
  for (let count = 0; date.getTime() <= deadline && count < SEARCH_ITERATIONS; count += 1) {
    if (!parsed.months.has(date.getMonth() + 1)) { date.setDate(1); date.setHours(0, 0, 0, 0); date.setMonth(date.getMonth() + 1); continue; }
    if (!dayMatches(parsed, date)) { date.setHours(0, 0, 0, 0); date.setDate(date.getDate() + 1); continue; }
    if (!parsed.hours.has(date.getHours())) { date.setMinutes(0, 0, 0); date.setHours(date.getHours() + 1); continue; }
    if (!parsed.minutes.has(date.getMinutes())) { date.setSeconds(0, 0); date.setMinutes(date.getMinutes() + 1); continue; }
    return date.getTime();
  }
  return null;
}

/** The fixed fraction of a task id that scales its jitter. */
function fractionFromId(id: string): number {
  if (/^[0-9a-f]{8}$/i.test(id)) return Number.parseInt(id, 16) / 4294967296;
  let hash = 5381;
  for (let index = 0; index < id.length; index += 1) hash = (hash << 5) + hash + id.charCodeAt(index) | 0;
  return (hash >>> 0) / 4294967296;
}

function jittered(task: KimiCronTask, parsed: Parsed, ideal: number, noJitter: boolean): number {
  if (noJitter) return ideal;
  if (task.recurring === false) {
    // A one-shot task moves earlier, and only off the hour or half hour.
    if (ideal % MINUTE_MS !== 0) return ideal;
    const minute = new Date(ideal).getMinutes();
    if (minute !== 0 && minute !== 30) return ideal;
    const shifted = ideal - ONE_SHOT_MAX_MS * fractionFromId(task.id);
    return shifted < task.createdAt ? ideal : shifted;
  }
  const after = nextKimiCronRun(parsed, ideal);
  const cap = Math.min((after !== null && after > ideal ? after - ideal : DAY_MS) * RECURRING_MAX_FRACTION, RECURRING_MAX_MS);
  return cap > 0 ? ideal + cap * fractionFromId(task.id) : ideal;
}

/** The next fire time over the tasks (cronService.ts getNextFireTime and
 * nextFireFor), or null with no task that fires. A task whose expression
 * does not parse is skipped, as Kimi skips it. */
export function kimiCronNextFire(tasks: Iterable<KimiCronTask>, now: number, noJitter: boolean): number | null {
  let min: number | null = null;
  for (const task of tasks) {
    let next: number | null;
    try {
      const parsed = parseKimiCron(task.cron);
      const cursor = task.lastFiredAt !== undefined && Number.isFinite(task.lastFiredAt) && task.lastFiredAt <= now ? task.lastFiredAt : undefined;
      const ideal = nextKimiCronRun(parsed, cursor !== undefined && cursor > task.createdAt ? cursor : task.createdAt);
      next = ideal === null ? null : jittered(task, parsed, ideal, noJitter);
    } catch { next = null; }
    if (next !== null && (min === null || next < min)) min = next;
  }
  return min;
}

/** Applies one main-agent wire-log row to the session's cron tasks (the
 * cron service's durable transition). */
export function applyKimiCronRow(tasks: Map<string, KimiCronTask>, row: Record<string, unknown>): void {
  if (row.type === "cron.add") {
    const task = row.task as Partial<KimiCronTask> | null | undefined;
    if (task && typeof task.id === "string" && typeof task.cron === "string" && typeof task.createdAt === "number") {
      tasks.set(task.id, { id: task.id, cron: task.cron, createdAt: task.createdAt,
        ...(typeof task.recurring === "boolean" ? { recurring: task.recurring } : {}),
        ...(typeof task.lastFiredAt === "number" ? { lastFiredAt: task.lastFiredAt } : {}) });
    }
  } else if (row.type === "cron.delete") {
    if (Array.isArray(row.ids)) for (const id of row.ids) if (typeof id === "string") tasks.delete(id);
  } else if (row.type === "cron.cursor") {
    const task = typeof row.id === "string" ? tasks.get(row.id) : undefined;
    if (task && typeof row.lastFiredAt === "number") tasks.set(task.id, { ...task, lastFiredAt: row.lastFiredAt });
  } else if (row.type === "forked") tasks.clear();
}

/** How long print mode waits past a fire time for the turn it starts (CRON_FIRE_GRACE_MS). */
export const KIMI_CRON_FIRE_GRACE_MS = 5_000;
