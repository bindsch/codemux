/**
 * Review a32: the shared turn driver's end stamp took one lock attempt,
 * so a session that ended while another codemux process held the registry
 * lock lost its stamp (the record stayed `ended: null` with a dead owner).
 * It now keeps the registry's full budget, as every other driver's end
 * does. Here another process releases the lock after the session began to
 * end; the stamp must land.
 */
import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { currentProcessIdentity } from "../src/session/registry-io.js";
import { engineSession, fakeTurnProcess } from "./helpers/session-turn-engine.js";

test("a turn-driver session that ends under a briefly held registry lock still stamps its end", async () => {
  const dir = mkdtempSync(join(tmpdir(), "codemux-a32-end-"));
  const registryPath = join(dir, "live-sessions.json");
  const noted: string[] = [];
  const errors = spyOn(console, "error").mockImplementation((...values: unknown[]) => { noted.push(values.map(String).join(" ")); });
  const proc = fakeTurnProcess();
  let session: ReturnType<typeof engineSession> | null = null;
  let releaser: ReturnType<typeof Bun.spawn> | null = null;
  try {
    session = engineSession({ options: { registryPath, spawnTurn: async () => proc } });
    await session.wait("session_started");
    session.user();
    proc.exit(0);
    await session.wait("turn_completed");
    // A live writer's lock (this process's identity), removed by another
    // process 600 ms later: the end stamp's wait blocks this event loop.
    const identity = currentProcessIdentity();
    const rival = join(dirname(registryPath), `.${basename(`${registryPath}.lock`)}.${identity.pid}.${randomUUID().slice(0, 8)}.held`);
    writeFileSync(rival, `${identity.pid}\n${identity.start ?? ""}\n`, { mode: 0o600 });
    releaser = Bun.spawn(["/bin/sh", "-c", `sleep 0.6; rm -f "${rival}"`], { stdout: "ignore", stderr: "ignore" });
    session.shutdown();
    const ended = await session.wait("session_ended", 8_000);
    expect(ended).toMatchObject({ exit_code: 0 });
    const file = JSON.parse(readFileSync(registryPath, "utf8")) as { sessions: Array<{ id: string; ended: string | null }> };
    expect(file.sessions).toHaveLength(1);
    expect(file.sessions[0]!.ended).not.toBeNull();
    expect(noted.join("\n")).not.toContain("cannot stamp the session end");
  } finally {
    errors.mockRestore();
    session?.dispose();
    await releaser?.exited;
    rmSync(dir, { recursive: true, force: true });
  }
}, 15_000);
