import { expect, spyOn, test } from "bun:test";
import { createUpkeep } from "../src/upkeep.js";

test("a sweep waits for the agent in a command that starts one, and runs at once elsewhere", async () => {
  const ran: string[] = [];
  const upkeep = createUpkeep();
  upkeep.run(() => void ran.push("library"));
  expect(ran).toEqual(["library"]);

  let atExit: (() => void) | undefined;
  upkeep.defer((task) => { atExit = task; });
  upkeep.defer(() => { throw new Error("registered twice"); });
  upkeep.run(() => void ran.push("first"));
  expect(ran).toEqual(["library"]);
  upkeep.schedule(1);
  await Bun.sleep(50);
  expect(ran).toEqual(["library", "first"]);

  // A codemux that ends before the timer still removes what was left, and
  // one failing sweep does not stop the next.
  const lines: string[] = [];
  const error = spyOn(console, "error").mockImplementation((line: string) => { lines.push(line); });
  try {
    upkeep.run(() => { throw new Error("denied"); });
    upkeep.run(() => void ran.push("last"));
    atExit!();
    atExit!();
  } finally { error.mockRestore(); }
  expect(ran).toEqual(["library", "first", "last"]);
  expect(lines).toEqual(["codemux: could not remove what an earlier run left behind: denied"]);
});
