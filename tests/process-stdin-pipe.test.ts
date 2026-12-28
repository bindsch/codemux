/**
 * The anonymous pipe of src/process-stdin-pipe.ts. The loader of the C
 * library call is a parameter, so every path that returns null is tested
 * on every platform. The real call runs on macOS only, where it exists.
 */
import { expect, test } from "bun:test";
import { closeSync, fstatSync, readSync, writeSync } from "node:fs";
import { openAnonymousPipe, pipeOpener, systemPipeCall, type PipeCall } from "../src/process-stdin-pipe.js";

test("another platform gets no pipe, and the C library is not loaded for it", () => {
  let loads = 0;
  const open = pipeOpener(() => { loads += 1; return () => 0; });
  for (const platform of ["linux", "win32", "freebsd"] as const) expect(open(platform)).toBeNull();
  expect(loads).toBe(0);
});

test("a call that cannot be loaded gives no pipe, and the load is not tried again", () => {
  let loads = 0;
  const open = pipeOpener(() => { loads += 1; throw new Error("dlopen failed"); });
  expect(open("darwin")).toBeNull();
  expect(open("darwin")).toBeNull();
  expect(loads).toBe(1);
});

test("a call that fails gives no pipe, and a later call that succeeds gives both descriptors", () => {
  let loads = 0;
  const results = [-1, 0];
  const call: PipeCall = (descriptors) => {
    const result = results.shift()!;
    if (result === 0) { descriptors[0] = 41; descriptors[1] = 42; }
    return result;
  };
  const open = pipeOpener(() => { loads += 1; return call; });
  // No free descriptors, for example: pipe(2) returns -1.
  expect(open("darwin")).toBeNull();
  expect(open("darwin")).toEqual({ readFd: 41, writeFd: 42 });
  expect(loads).toBe(1);
});

test("the real loader gives pipe(2) on macOS and throws where the macOS C library is absent", () => {
  if (process.platform !== "darwin") {
    expect(() => systemPipeCall()).toThrow();
    // The default opener therefore gives no pipe even when asked as macOS.
    expect(pipeOpener()("darwin")).toBeNull();
    expect(openAnonymousPipe()).toBeNull();
    return;
  }
  const ends = openAnonymousPipe();
  expect(ends).not.toBeNull();
  try {
    expect(ends!.readFd).not.toBe(ends!.writeFd);
    expect(fstatSync(ends!.readFd).isFIFO()).toBe(true);
    expect(fstatSync(ends!.writeFd).isFIFO()).toBe(true);
    // What is written to one end is read from the other.
    expect(writeSync(ends!.writeFd, "through")).toBe(7);
    const buffer = Buffer.alloc(16);
    expect(buffer.subarray(0, readSync(ends!.readFd, buffer)).toString()).toBe("through");
  } finally {
    closeSync(ends!.readFd);
    closeSync(ends!.writeFd);
  }
});
