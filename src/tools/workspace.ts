import { isUtf8 } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { redactSecrets } from "../security.js";
import { runCommand, type CommandResult, type CommandSpec } from "./command.js";
import { containerSettings, inside, type ContainerConfig, type ContainerSettings, type Mount } from "./container.js";

/** Operator-owned settings from the server config file. Never accepted from a tool call. */
export interface ExecutionConfig {
  /** Absolute directory that contains every workspace. */
  root: string;
  commands?: Record<string, CommandSpec>;
  /** Run every command in a container. Without it they run directly on this machine. */
  container?: ContainerConfig;
}

const MAX_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_READ_CHARS = 20_000;
const MAX_GUARDED = 200;
const MAX_ENTRIES = 500;
const MAX_EDITS = 100;
const MAX_MATCHES = 100;
const MAX_SEARCH_FILES = 5_000;
const NAME = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const SKIPPED_DIRS = new Set(["node_modules"]);
export const MAX_SNAPSHOT_FILES = 20_000;
export const MAX_SNAPSHOT_BYTES = 256 * 1024 * 1024;
// Links and pipes are rejected after opening. Windows has neither flag.
const OPEN_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

export const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

export { inside };

/**
 * Git metadata can execute code on the host (hooks, config), and dotenv files
 * hold secrets that would be sent to a model provider.
 */
export function isProtected(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === ".git" || (/^\.env(\..+)?$/.test(lower) && !/\.(example|sample|template)$/.test(lower));
}

export const excludedFromCopy = (name: string) =>
  isProtected(name) || /^(node_modules|\.env(\..*)?|\.building-blocks-checkpoints)$/i.test(name);

const protectedPath = (root: string, real: string) => path.relative(root, real).split(path.sep).some(isProtected);

/** Syntax check shared by plan validation and execution. Returns normalized segments. */
export function relativeSegments(input: string): string[] {
  if (typeof input !== "string" || input.includes("\0")) throw new Error("Path must be a string without null bytes.");
  const segments = input.replace(/\\/g, "/").split("/").filter((s) => s !== "" && s !== ".");
  if (/^[\\/]/.test(input) || segments.some((s) => s === ".." || s.includes(":"))) {
    throw new Error(`Path "${input}" must be relative and stay inside the workspace.`);
  }
  for (const s of segments) {
    // Windows strips trailing dots and spaces and maps device names, so the
    // checked name would differ from the opened one.
    if (/[. ]$/.test(s) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(s)) throw new Error(`Path "${input}" uses a reserved name.`);
    if (isProtected(s)) throw new Error(`Path "${input}" is protected.`);
  }
  return segments;
}

const UNSAFE = "This workspace is locked because an earlier command may still be running in it. The operator must stop that process and restart the server.";

export class Workspace {
  private chain: Promise<unknown> = Promise.resolve();
  private waiting = 0;
  /** Set when a command's processes could not be confirmed gone. Cleared only by a restart. */
  unsafe = false;

  constructor(readonly root: string, private readonly commands: Record<string, CommandSpec>, private readonly isolated = false,
    private readonly container?: ContainerSettings & { executionRoot: string }, private readonly modules?: string) {}

  /** A file tool, command or gate check is running or waiting, so files may be half-written. */
  get busy() { return this.unsafe || this.waiting > 0; }

  /** File tools, commands and gate checks take turns, so none sees another's half-finished change. */
  exclusive<T>(fn: () => T | Promise<T>): Promise<T> {
    this.waiting++;
    const run = this.chain.then(() => {
      if (this.unsafe) throw new Error(UNSAFE);
      return fn();
    }).finally(() => { this.waiting--; });
    this.chain = run.catch(() => undefined);
    return run;
  }

  private display(target: string): string {
    return path.relative(this.root, target).split(path.sep).join("/") || ".";
  }

  /** Resolve a path and check where it really lands, following links and Windows short names. */
  private resolve(input: string): string {
    const segments = relativeSegments(input);
    if (this.isolated && segments.some(excludedFromCopy)) throw Error("Path is excluded from task workspaces.");
    const target = path.join(this.root, ...segments);
    let existing = target;
    while (!fs.lstatSync(existing, { throwIfNoEntry: false })) existing = path.dirname(existing);
    let real: string;
    try {
      real = fs.realpathSync.native(existing);
    } catch {
      throw new Error(`Path "${input}" goes through a broken link.`);
    }
    if (!inside(this.root, real)) throw new Error(`Path "${input}" leaves the workspace through a link.`);
    if (protectedPath(this.root, real)) throw new Error(`Path "${input}" is protected.`);
    if (this.isolated && (path.relative(existing, real) || fs.statSync(real).isFile() && fs.statSync(real).nlink !== 1))
      throw new Error("Links are unavailable in task workspaces.");
    return path.join(real, path.relative(existing, target));
  }

  /**
   * Read a regular file through one handle. The size and type come from the
   * open file, and its real path is checked again after opening, so swapping the
   * path between the checks and the read doesn't redirect it.
   */
  private readRegular(target: string, label: string, max = MAX_FILE_BYTES, oneName = this.isolated): Buffer {
    const fd = fs.openSync(target, OPEN_FLAGS);
    try {
      const info = fs.fstatSync(fd, { bigint: true });
      if (!info.isFile() || (oneName && info.nlink !== 1n)) throw new Error(`"${label}" is not a file.`);
      if (info.size > max) throw new Error(`File "${label}" exceeds ${max} bytes.`);
      const real = fs.realpathSync.native(target);
      if (!inside(this.root, real) || protectedPath(this.root, real) || fs.statSync(real, { bigint: true }).ino !== info.ino) {
        throw new Error(`"${label}" changed while it was being opened. Try again.`);
      }
      const data = Buffer.alloc(Number(info.size));
      let used = 0;
      for (let n = 1; n > 0 && used < data.length; used += n) n = fs.readSync(fd, data, used, data.length - used, used);
      return data.subarray(0, used);
    } finally {
      fs.closeSync(fd);
    }
  }

  private load(input: string): { target: string; data: Buffer; text: string } {
    const target = this.resolve(input);
    const stat = fs.statSync(target, { throwIfNoEntry: false });
    if (!stat) throw new Error(`File "${input}" does not exist.`);
    // Opening a directory reports a different error on each platform.
    if (!stat.isFile()) throw new Error(`"${input}" is not a file.`);
    const data = this.readRegular(target, input);
    if (data.includes(0)) throw new Error(`File "${input}" is binary.`);
    return { target, data, text: data.toString("utf8") };
  }

  read(input: string, offset = 0, limit = MAX_READ_CHARS) {
    const { target, data, text } = this.load(input);
    return { path: this.display(target), sha256: sha256(data), bytes: data.length, ...page(redactSecrets(text), offset, limit) };
  }

  /** A text file's contents for a reviewer's diff, or null when there is no such file. The caller redacts it. */
  textForDiff(input: string): string | null {
    if (!fs.statSync(this.resolve(input), { throwIfNoEntry: false })) return null;
    try { return this.load(input).text; } catch { return "(contents can't be shown)"; }
  }

  reportVersion(input: string) {
    return fs.statSync(this.resolve(input), { bigint: true, throwIfNoEntry: false })?.mtimeNs;
  }

  /** Contents for a gate check, without redaction or paging. */
  readForCheck(input: string) {
    const { data, text } = this.load(input);
    return { text, sha256: sha256(data) };
  }

  /**
   * Contents of a path from files(), without redaction. Refuses links, including
   * hard links, because the file's other name may be outside the workspace.
   * Binary files come back empty, with their size.
   */
  readForMap(input: string, max: number) {
    const target = path.join(this.root, ...relativeSegments(input));
    if (this.resolve(input) !== target) throw new Error("Links are left out of the map.");
    const data = this.readRegular(target, input, max, true);
    if (fs.realpathSync.native(target) !== target) throw new Error("Links are left out of the map.");
    return { text: data.includes(0) ? "" : data.toString("utf8"), bytes: data.length };
  }

  private *walk(dir: string, recursive: boolean): Generator<{ file: string; directory: boolean }> {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      // Links are listed by neither tool. Reading one directly still goes through resolve().
      if (!(entry.isFile() || entry.isDirectory()) || (this.isolated ? excludedFromCopy(entry.name) : isProtected(entry.name))) continue;
      const file = path.join(dir, entry.name);
      yield { file, directory: entry.isDirectory() };
      if (recursive && entry.isDirectory() && !SKIPPED_DIRS.has(entry.name)) yield* this.walk(file, true);
    }
  }

  list(input = ".", recursive = false) {
    const target = this.resolve(input);
    if (!fs.statSync(target, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`"${input}" is not a directory.`);
    const entries: string[] = [];
    let truncated = false;
    for (const { file, directory } of this.walk(target, recursive)) {
      if (entries.length >= MAX_ENTRIES) { truncated = true; break; }
      entries.push(this.display(file) + (directory ? "/" : ""));
    }
    return { path: this.display(target), entries, truncated };
  }

  /**
   * File paths, nearest to the top first. Leaves out links, whatever task copies
   * leave out, and the contents of skipped folders. Looks at no more than
   * `entries` names, so a huge folder can't hold up the server.
   */
  files(limit: number, skip: ReadonlySet<string>, entries = limit * 4) {
    const files: string[] = [];
    const folders = [this.root];
    for (const dir of folders) {
      const found: fs.Dirent[] = [];
      let full = false;
      try {
        const open = fs.opendirSync(dir);
        try {
          for (let entry; (entry = open.readSync());) {
            if (--entries < 0) { full = true; break; }
            found.push(entry);
          }
        } finally { open.closeSync(); }
        // A folder queued earlier may have been replaced by a link since.
        if (fs.realpathSync.native(dir) !== dir) continue;
      } catch { continue; }
      for (const entry of found.sort((a, b) => a.name.localeCompare(b.name))) {
        if (excludedFromCopy(entry.name)) continue;
        if (entry.isDirectory()) {
          if (!skip.has(entry.name.toLowerCase())) folders.push(path.join(dir, entry.name));
        } else if (entry.isFile()) {
          if (files.length >= limit) return { files, truncated: true };
          files.push(this.display(path.join(dir, entry.name)));
        }
      }
      if (full) return { files, truncated: true };
    }
    return { files, truncated: false };
  }

  search(query: string, input = ".") {
    if (!query) throw new Error("query must not be empty.");
    const target = this.resolve(input);
    const stat = fs.statSync(target, { throwIfNoEntry: false });
    if (!stat) throw new Error(`"${input}" does not exist.`);
    const matches: Array<{ path: string; line: number; text: string }> = [];
    let scanned = 0;
    let truncated = false;
    const files = stat.isDirectory() ? this.walk(target, true) : [{ file: target, directory: false }];
    scan: for (const { file, directory } of files) {
      if (directory) continue;
      if (++scanned > MAX_SEARCH_FILES) { truncated = true; break; }
      let data: Buffer;
      try { data = this.readRegular(file, this.display(file)); }
      catch { continue; }
      if (data.includes(0)) continue;
      for (const [i, line] of redactSecrets(data.toString("utf8")).split("\n").entries()) {
        if (!line.includes(query)) continue;
        if (matches.length >= MAX_MATCHES) { truncated = true; break scan; }
        matches.push({ path: this.display(file), line: i + 1, text: line.trim().slice(0, 240) });
      }
    }
    return { matches, truncated };
  }

  /**
   * Create a file, or replace one the caller has read. The hash requirement
   * stops parallel specialists from silently overwriting each other.
   */
  write(input: string, content: string, expected?: string) {
    if (typeof content !== "string") throw new Error("content must be a string.");
    const data = Buffer.from(content, "utf8");
    if (data.length > MAX_FILE_BYTES) throw new Error(`content exceeds ${MAX_FILE_BYTES} bytes.`);
    if (relativeSegments(input).length === 0) throw new Error("path must name a file.");
    const target = this.resolve(input);
    const stat = fs.statSync(target, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) throw new Error(`"${input}" is not a file.`);
    const current = stat ? sha256(this.readRegular(target, input)) : undefined;
    if (current && !expected) throw new Error(`"${input}" already exists. Read it and pass its sha256 as expected_sha256.`);
    if (expected && expected !== current) {
      throw new Error(current ? `"${input}" changed since you read it. Read it again before writing.` : `"${input}" no longer exists.`);
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const parent = fs.realpathSync.native(path.dirname(target));
    if (!inside(this.root, parent) || protectedPath(this.root, parent)) throw new Error(`Path "${input}" leaves the workspace through a link.`);
    const temp = path.join(path.dirname(target), `.${randomUUID()}.tmp`);
    try {
      fs.writeFileSync(temp, data, { flag: "wx", mode: stat ? stat.mode & 0o777 : 0o644 });
      fs.renameSync(temp, target);
    } catch (e) {
      fs.rmSync(temp, { force: true });
      throw e;
    }
    return { path: this.display(target), sha256: sha256(data), bytes: data.length, created: !stat };
  }

  /** Replace exact pieces of text. Either every edit applies or the file stays as it was. */
  edit(input: string, edits: unknown, expected?: string) {
    if (!Array.isArray(edits) || !edits.length || edits.length > MAX_EDITS) throw new Error(`edits must hold 1 to ${MAX_EDITS} changes.`);
    const { data } = this.load(input);
    const current = sha256(data);
    if (expected && expected !== current) throw new Error(`"${input}" changed since you read it. Read it again before writing.`);
    if (!isUtf8(data)) throw new Error(`"${input}" is not a UTF-8 text file.`);
    let text = data.toString("utf8");
    // Models write \n even when the file uses Windows line endings.
    const windows = /\r\n/.test(text) && !/(?<!\r)\n/.test(text);
    const lines = (value: string) => windows ? value.replace(/\r?\n/g, "\r\n") : value;
    for (const [i, edit] of edits.entries()) {
      if (!edit || typeof edit.find !== "string" || !edit.find || typeof edit.replace !== "string") throw new Error(`edits[${i}] needs find and replace strings, and find can't be empty.`);
      const find = lines(edit.find), at = text.indexOf(find);
      if (at < 0) throw new Error(`edits[${i}].find is not in "${input}". Nothing was changed. Read the file again and copy the text exactly.`);
      if (text.indexOf(find, at + 1) >= 0) throw new Error(`edits[${i}].find matches several places in "${input}". Nothing was changed. Include more of the text around it.`);
      text = text.slice(0, at) + lines(edit.replace) + text.slice(at + find.length);
      if (text.length > MAX_FILE_BYTES) break; // write() reports the size.
    }
    return this.write(input, text, current);
  }

  /**
   * Hash of every file's contents, to tell whether a command changed anything.
   * Skips .git and node_modules. Throws when the workspace is too large to hash.
   */
  async snapshot(files?: Map<string, string>): Promise<string> {
    const lines: string[] = [];
    let total = 0;
    const visit = async (dir: string): Promise<void> => {
      for (const entry of await fs.promises.readdir(dir, { withFileTypes: true })) {
        const name = entry.name.toLowerCase();
        if (name === ".git" || SKIPPED_DIRS.has(name)) continue;
        const file = path.join(dir, entry.name);
        const at = this.display(file);
        if (entry.isDirectory()) await visit(file);
        else if (entry.isSymbolicLink()) lines.push(`link ${at} ${await fs.promises.readlink(file)}`);
        else if (entry.isFile()) {
          total += (await fs.promises.stat(file)).size;
          if (lines.length >= MAX_SNAPSHOT_FILES || total > MAX_SNAPSHOT_BYTES) throw new Error("The workspace is too large to compare between commands.");
          const hash = sha256(await fs.promises.readFile(file));
          lines.push(`file ${at} ${hash}`);
          if (files && !protectedPath(this.root, file)) files.set(at, hash);
        }
      }
    };
    await visit(this.root);
    return sha256(JSON.stringify(lines.sort()));
  }

  /**
   * Parts of the workspace a container may read but not change. The user's own
   * tools run code from both, outside any container.
   */
  private readonlyMounts(): Mount[] {
    const mounts: Mount[] = [];
    const folders = [this.root];
    for (const dir of folders) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name), name = entry.name.toLowerCase();
        const guarded = name === ".git" || SKIPPED_DIRS.has(name);
        if (entry.isSymbolicLink()) continue;
        if (isProtected(entry.name) && !guarded) {
          throw new Error(`Commands can't use a container while "${this.display(file)}" is in the workspace, because they could read it. Move it, or use task isolation.`);
        }
        if (guarded) mounts.push({ source: file, target: this.display(file) });
        else if (entry.isDirectory()) folders.push(file);
        if (mounts.length > MAX_GUARDED || folders.length > MAX_SNAPSHOT_FILES) throw new Error("The workspace is too large to run in a container.");
      }
    }
    return mounts;
  }

  private prepareContainer() {
    if (!this.container) return undefined;
    const link = path.join(this.root, "node_modules");
    if (this.modules && fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) {
      // A link to this machine leads nowhere inside a container. Mount the real folder there instead.
      fs.unlinkSync(link);
      fs.mkdirSync(link);
    }
    const readonly = this.readonlyMounts();
    if (this.modules && fs.statSync(this.modules, { throwIfNoEntry: false })?.isDirectory()) {
      const at = readonly.find(m => m.target === "node_modules");
      if (at) at.source = this.modules;
    }
    return { settings: this.container, readonly, agentFolders: [this.container.executionRoot] };
  }

  /** Paths for a command line. Each must be an existing file here that no program would take for an option. */
  private fileArguments(files: string[]): string[] {
    if (files.length > MAX_COMMAND_FILES) throw new Error(`Pass at most ${MAX_COMMAND_FILES} files.`);
    return [...new Set(files.map((file) => {
      const target = this.resolve(file);
      if (!fs.statSync(target, { throwIfNoEntry: false })?.isFile()) throw new Error(`"${file}" is not a file.`);
      const shown = path.relative(this.root, target).split(path.sep).join("/");
      if (!/^[\p{L}\p{N}_.[(]/u.test(shown) || /[\p{Cc}*?]/u.test(shown)) throw new Error(`File name "${file}" can't be passed to a command.`);
      return shown;
    }))];
  }

  async run(name: string, signal?: AbortSignal, files: string[] = []): Promise<CommandResult> {
    if (!Object.hasOwn(this.commands, name)) {
      throw new Error(`Unknown command "${name}". Available: ${Object.keys(this.commands).join(", ") || "none"}.`);
    }
    const spec = this.commands[name];
    if (files.length && !spec.accepts_files) throw new Error(`Command "${name}" doesn't accept files. Run it without them.`);
    const argv = [...spec.argv, ...this.fileArguments(files)];
    const container = this.prepareContainer();
    const marker = path.join(this.root, "..", "running");
    if (this.isolated) await fs.promises.writeFile(marker, "", { flag: "wx", flush: true });
    const result = await runCommand({ ...spec, argv }, this.root, signal, container);
    if (result.still_running) this.unsafe = true;
    else if (this.isolated) await fs.promises.unlink(marker);
    return result;
  }
}

/** Node's filesystem messages contain absolute host paths. Keep only the code. */
export function publicError(e: unknown): string {
  const err = e as NodeJS.ErrnoException;
  return err.syscall ? `File operation failed (${err.code}).` : redactSecrets(err.message);
}

/** A bounded slice of text with the offset to continue from. */
export function page(text: string, offset = 0, limit = MAX_READ_CHARS) {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1) {
    throw new Error("offset must be a non-negative integer and limit a positive integer.");
  }
  const end = Math.min(text.length, offset + Math.min(limit, MAX_READ_CHARS));
  return { offset, text: text.slice(offset, end), total_chars: text.length, next_offset: end < text.length ? end : null };
}

const MAX_COMMAND_FILES = 50;

export class ExecutionRuntime {
  readonly root: string;
  readonly commands: Record<string, CommandSpec>;
  readonly container?: ContainerSettings & { executionRoot: string };
  private readonly open = new Map<string, Workspace>();

  constructor(config: ExecutionConfig) {
    if (!config || typeof config.root !== "string" || !path.isAbsolute(config.root)) {
      throw new Error("execution.root must be an absolute path.");
    }
    if (!fs.statSync(config.root, { throwIfNoEntry: false })?.isDirectory()) throw new Error("execution.root must be an existing directory.");
    this.root = fs.realpathSync.native(config.root);
    if (config.container !== undefined) this.container = { ...containerSettings(config.container), executionRoot: this.root };
    this.commands = Object.create(null) as Record<string, CommandSpec>;
    for (const [name, spec] of Object.entries(config.commands ?? {})) {
      if (!NAME.test(name)) throw new Error(`Invalid execution command name "${name}".`);
      if (!Array.isArray(spec?.argv) || !spec.argv.length || spec.argv.some((a) => typeof a !== "string") || !spec.argv[0]) {
        throw new Error(`execution.commands.${name}.argv must be a non-empty array of strings.`);
      }
      const ms = spec.timeout_ms;
      if (ms !== undefined && (!Number.isSafeInteger(ms) || ms < 1 || ms > 3_600_000)) {
        throw new Error(`execution.commands.${name}.timeout_ms must be between 1 and 3600000.`);
      }
      if (spec.accepts_files !== undefined && typeof spec.accepts_files !== "boolean") {
        throw new Error(`execution.commands.${name}.accepts_files must be true or false.`);
      }
      this.commands[name] = { argv: [...spec.argv], description: spec.description, timeout_ms: ms, accepts_files: spec.accepts_files };
    }
  }

  workspace(name: string): Workspace {
    const target = path.join(this.root, ...relativeSegments(name));
    if (!fs.statSync(target, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`Workspace "${name}" must be an existing directory under the configured execution root.`);
    }
    const real = fs.realpathSync.native(target);
    if (!inside(this.root, real)) throw new Error(`Workspace "${name}" leaves the execution root through a link.`);
    if (protectedPath(this.root, real)) throw new Error(`Workspace "${name}" is protected.`);
    for (const other of this.open.values()) {
      if (other.unsafe && (inside(other.root, real) || inside(real, other.root))) throw new Error(UNSAFE);
    }
    let ws = this.open.get(real);
    if (!ws) this.open.set(real, ws = new Workspace(real, this.commands, false, this.container));
    return ws;
  }

  /** Nested workspaces share files, so they conflict as well. */
  overlaps(a: string, b: string): boolean {
    const [x, y] = [this.workspace(a).root, this.workspace(b).root];
    return inside(x, y) || inside(y, x);
  }
}
