/**
 * Reading and copying a directory tree that another process can change at
 * the same time.
 *
 * A private harness home is writable by the sandboxed harness that ran in
 * it, and a process that harness left behind can still be running when
 * codemux reads the home from outside the sandbox. A check by path
 * (`lstat`, a directory listing) followed by an open by path is two
 * lookups: between them the process can put a symbolic link where a file
 * or a directory was, and codemux would read a file outside the sandbox
 * and store the copy where the sandbox can read it, or write through a
 * linked directory.
 *
 * So nothing here is looked up twice. A directory is opened once, without
 * following a link, and held open. Its entries are then reached from that
 * open directory, not from its name: through `/proc/self/fd/<fd>/<name>`
 * on Linux and `/.vol/<device>/<inode>/<name>` on macOS (the open
 * descriptor keeps the inode from being reused). The entry itself is
 * opened without following a link, and its type is read from the open
 * descriptor. On a platform with neither path form the entry is opened by
 * name after a check that the name still leads to the open directory;
 * that check narrows the race and does not close it.
 */
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, type Dirent } from "node:fs";
import { join } from "node:path";
import { writeAllSync } from "./write-all.js";

const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const DIRECTORY = constants.O_DIRECTORY ?? 0;
const COPY_CHUNK_BYTES = 1024 * 1024;
/** What an open without following answers for a link, a socket or a device with no driver. */
const NOT_OPENABLE = new Set(["ELOOP", "EMLINK", "ENXIO", "EOPNOTSUPP", "ENOTDIR"]);

const errorCode = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? "";

/** A directory held open, and the way to its entries that does not go through its name. */
export class OpenDirectory {
  private constructor(private readonly fd: number, private readonly dev: bigint, private readonly ino: bigint, readonly path: string) {}

  /** Opens `path`; its last component is not followed when it is a link. */
  static open(path: string): OpenDirectory { return OpenDirectory.openAt(path, path); }

  private static openAt(lookup: string, path: string): OpenDirectory {
    let fd: number;
    try { fd = openSync(lookup, constants.O_RDONLY | DIRECTORY | NOFOLLOW); }
    catch (error) {
      if (!NOT_OPENABLE.has(errorCode(error))) throw error;
      throw new Error(`${path} is not a real directory (a symbolic link or another file type)`);
    }
    try {
      const stat = fstatSync(fd, { bigint: true });
      if (!stat.isDirectory()) throw new Error(`${path} is not a real directory (a symbolic link or another file type)`);
      const uid = process.getuid?.();
      if (uid !== undefined && stat.uid !== BigInt(uid)) throw new Error(`${path} belongs to another user`);
      return new OpenDirectory(fd, stat.dev, stat.ino, path);
    } catch (error) {
      closeSync(fd);
      throw error;
    }
  }

  /** The open directory as a path that does not depend on its name, or null where no such path exists. */
  private anchor(): string | null {
    if (process.platform === "linux" && existsSync("/proc/self/fd")) return `/proc/self/fd/${this.fd}`;
    if (process.platform === "darwin") return `/.vol/${this.dev}/${this.ino}`;
    return null;
  }

  /** Without an anchor: the name must still lead to the directory that is open. */
  private byName(): string {
    const now = lstatSync(this.path, { bigint: true, throwIfNoEntry: false });
    if (now === undefined || now.dev !== this.dev || now.ino !== this.ino) throw new Error(`${this.path} changed while it was read`);
    return this.path;
  }

  /** The lookup path of the entry `name` of this directory. */
  entry(name: string): string {
    if (name === "" || name === "." || name === ".." || name.includes("/") || name.includes("\0")) throw new Error(`not an entry name: ${JSON.stringify(name)}`);
    return join(this.anchor() ?? this.byName(), name);
  }

  list(): Dirent[] { return readdirSync(this.anchor() ?? this.byName(), { withFileTypes: true }); }

  /** Opens the directory `name` of this one; refuses a link or another file type. */
  child(name: string): OpenDirectory { return OpenDirectory.openAt(this.entry(name), join(this.path, name)); }

  /** Creates the directory `name` in this one and opens it. An entry of that name already there is an error. */
  make(name: string, mode = 0o700): OpenDirectory {
    mkdirSync(this.entry(name), { mode });
    return this.child(name);
  }

  /** Opens the directory `name` of this one and creates it first when it
   * is missing. mkdir does not follow a link at the name, and the open
   * refuses one, so nothing is created through a link. */
  ensure(name: string, mode = 0o700): OpenDirectory {
    try { mkdirSync(this.entry(name), { mode }); }
    catch (error) { if (errorCode(error) !== "EEXIST") throw error; }
    return this.child(name);
  }

  /** Whether `path` still names this open directory. */
  isAt(path: string): boolean {
    const now = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    return now !== undefined && now.dev === this.dev && now.ino === this.ino;
  }

  /** Opens the regular file `name` for reading. Null when the entry is
   * missing or is not a regular file (a link, a directory, a FIFO): the
   * type is read from the open descriptor, never from the name. */
  openFile(name: string): number | null {
    let fd: number;
    try { fd = openSync(this.entry(name), constants.O_RDONLY | constants.O_NONBLOCK | NOFOLLOW); }
    catch (error) {
      if (errorCode(error) === "ENOENT" || NOT_OPENABLE.has(errorCode(error))) return null;
      throw error;
    }
    if (fstatSync(fd).isFile()) return fd;
    closeSync(fd);
    return null;
  }

  /** The regular file `name` as UTF-8 text, or null when there is none. More than `maxBytes` is an error. */
  readText(name: string, maxBytes: number): string | null {
    const fd = this.openFile(name);
    if (fd === null) return null;
    try {
      const chunks: Buffer[] = [];
      let total = 0;
      for (;;) {
        const chunk = Buffer.allocUnsafe(Math.min(COPY_CHUNK_BYTES, maxBytes + 1 - total));
        const read = readSync(fd, chunk, 0, chunk.length, null);
        if (read === 0) break;
        chunks.push(chunk.subarray(0, read));
        if ((total += read) > maxBytes) throw new Error(`${join(this.path, name)} exceeds ${maxBytes} bytes`);
      }
      return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, total));
    } finally { closeSync(fd); }
  }

  /** Creates the file `name` with `text`. An entry of that name already there, a link included, is an error. */
  writeNew(name: string, text: string, mode = 0o600): void {
    const fd = openSync(this.entry(name), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, mode);
    try { writeAllSync(fd, text); } finally { closeSync(fd); }
  }

  close(): void { closeSync(this.fd); }
}

export interface TreeCopyOptions {
  /** Entries the copy may visit before it stops with an error. */
  maxEntries: number;
  /** Bytes one file may hold before the copy stops with an error. */
  maxFileBytes: number;
  /** Names left out at the top of the tree. */
  skip?: ReadonlySet<string>;
  /** Text to add at the end of one file's copy, or null. `endsWithLineFeed`
   * is true for an empty file. */
  append?(parts: readonly string[], endsWithLineFeed: boolean): string | null;
  /** Called after an entry was listed and before it is opened (tests swap the entry here). */
  beforeOpen?(parts: readonly string[]): void;
}

function copyFile(source: number, to: OpenDirectory, name: string, parts: readonly string[], options: TreeCopyOptions): void {
  const target = openSync(to.entry(name), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600);
  try {
    const chunk = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
    let total = 0, last = 0x0a;
    for (;;) {
      const read = readSync(source, chunk, 0, chunk.length, null);
      if (read === 0) break;
      if ((total += read) > options.maxFileBytes) throw new Error(`${parts.join("/")} exceeds ${options.maxFileBytes} bytes`);
      last = chunk[read - 1]!;
      writeAllSync(target, chunk.subarray(0, read));
    }
    const extra = options.append?.(parts, last === 0x0a) ?? null;
    if (extra !== null) writeAllSync(target, extra);
  } finally { closeSync(target); }
}

/** Copies the regular files and directories of `from` into the empty
 * directory `to`. Links and other file types are left out. An entry that
 * was listed as a regular file or a directory and is something else when
 * it is opened stops the copy with an error: something replaced it. */
export function copyTreeNoFollow(from: OpenDirectory, to: OpenDirectory, options: TreeCopyOptions,
  parts: readonly string[] = [], budget = { left: options.maxEntries }): void {
  for (const entry of from.list()) {
    if (parts.length === 0 && options.skip?.has(entry.name)) continue;
    if ((budget.left -= 1) < 0) throw new Error(`the tree holds more than ${options.maxEntries} entries`);
    if (!entry.isDirectory() && !entry.isFile()) continue;
    const here = [...parts, entry.name];
    options.beforeOpen?.(here);
    if (entry.isDirectory()) {
      const source = from.child(entry.name);
      try {
        const target = to.make(entry.name);
        try { copyTreeNoFollow(source, target, options, here, budget); } finally { target.close(); }
      } finally { source.close(); }
      continue;
    }
    const fd = from.openFile(entry.name);
    if (fd === null) throw new Error(`${here.join("/")} was a regular file when it was listed and is not one now (a symbolic link or another file type)`);
    try { copyFile(fd, to, entry.name, here, options); } finally { closeSync(fd); }
  }
}

/** Creates the directories `names`, one below the other, under the
 * existing directory `root`, and returns the path of the last one. A
 * recursive mkdir follows a link at any component and creates the rest
 * behind it, so a check made afterward comes too late. Here each
 * component is created in the open directory above it and opened without
 * following a link: a link or another file type at any component under
 * `root` is an error, and nothing is created behind it. */
export function ensureDirectoriesNoFollow(root: string, names: readonly string[], mode = 0o700): string {
  const opened = [OpenDirectory.open(root)];
  try {
    for (const name of names) opened.push(opened.at(-1)!.ensure(name, mode));
    return opened.at(-1)!.path;
  } finally {
    for (const directory of opened) directory.close();
  }
}
