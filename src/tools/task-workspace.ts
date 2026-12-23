import { execFile } from "node:child_process";
import { setImmediate } from "node:timers/promises";
import { createHash, randomUUID } from "node:crypto";
import { isUtf8 } from "node:buffer";
import fs from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { redactSecrets } from "../security.js";
import type { SwarmRecord, TaskRecord } from "../types.js";
import { MAX_DIFF_CHARS } from "./diff.js";
import { ExecutionRuntime, Workspace, inside, excludedFromCopy, relativeSegments, sha256,
  MAX_SNAPSHOT_BYTES, MAX_SNAPSHOT_FILES } from "./workspace.js";

type Index = Map<string, string>;
type Edit = { file: string; before?: string; after?: string; mode: number };
const exists = async (file: string) => fs.lstat(file).catch(e => {
  if (e.code !== "ENOENT") throw e;
  return undefined;
});
const MAX_PATHS = 64, MAX_DIFFED_FILE = 256 * 1024;
const durable = { flag: "wx", flush: true } as const;

// Yield between chunks even for a single large binary.
async function hashFile(data: Buffer) {
  const hash = createHash("sha256");
  const chunk = 4 * 1024 * 1024;
  for (let i = 0; i < data.length; i += chunk) {
    if (i) await setImmediate();
    hash.update(data.subarray(i, i + chunk));
  }
  return hash.digest("hex");
}

async function regular(file: string, hash?: string) {
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_SNAPSHOT_BYTES) throw Error("Unsafe or oversized workspace file.");
  const data = await fs.readFile(file);
  if (hash && await hashFile(data) !== hash) throw Error("Workspace file changed during merge.");
  return data;
}

// No aliases, including short names, are allowed in a merge plan.
async function target(root: string, file: string) {
  const parts = relativeSegments(file);
  if (!file || parts.join("/") !== file || parts.some(excludedFromCopy)) throw Error("Invalid task file name.");
  let at = root;
  for (const part of parts) {
    at = path.join(at, part);
    const stat = await exists(at);
    if (stat && (stat.isSymbolicLink() || await fs.realpath(at) !== at))
      throw Error("Links and aliases cannot be merged.");
  }
  return at;
}

async function scan(root: string, copy?: string): Promise<Index> {
  if (await fs.realpath(root) !== root) throw Error("Task workspace root changed.");
  const files: Index = new Map();
  let size = 0;
  const queue: { file: string; mode: number }[] = [];
  async function visit(prefix: string) {
    for (const entry of await fs.readdir(path.join(root, prefix), { withFileTypes: true })) {
      if (excludedFromCopy(entry.name)) continue;
      const file = prefix + entry.name;
      if (relativeSegments(file).join("/") !== file) throw Error("Unsupported task path.");
      const stat = await fs.lstat(path.join(root, file));
      if (stat.isDirectory()) {
        if (copy) await fs.mkdir(path.join(copy, "work", file));
        await visit(file + "/");
        continue;
      }
      if (!stat.isFile() || stat.nlink !== 1) throw Error("Task workspaces require regular files and directories. Remove links.");
      if (queue.length >= MAX_SNAPSHOT_FILES || (size += stat.size) > MAX_SNAPSHOT_BYTES)
        throw Error("Task workspace exceeds 20,000 files or 256 MiB.");
      queue.push({ file, mode: stat.mode & 0o777 });
    }
  }
  await visit("");
  // Bound outstanding I/O and wait for every worker before releasing the lock.
  const blobs = new Map<string, Promise<void>>();
  let cursor = 0;
  async function worker() {
    while (cursor < queue.length) {
      const { file, mode } = queue[cursor++];
      const source = path.join(root, file);
      if (await fs.realpath(source) !== source) throw Error("Workspace path changed during scan.");
      const data = await regular(source);
      const hash = await hashFile(data);
      files.set(file, hash);
      if (copy) {
        const blob = path.join(copy, hash);
        if (!blobs.has(hash)) blobs.set(hash, fs.writeFile(blob, data, { flag: "wx" }));
        await blobs.get(hash);
        const dest = path.join(copy, "work", file);
        await fs.copyFile(blob, dest, fs.constants.COPYFILE_FICLONE | fs.constants.COPYFILE_EXCL);
        await fs.chmod(dest, mode);
      }
    }
  }
  const results = await Promise.allSettled(Array.from({ length: 8 }, worker));
  for (const result of results) if (result.status === "rejected") throw result.reason;
  return files;
}

class GitMissing extends Error {}

/**
 * Run git with fixed arguments and no user, system or repository settings.
 * cwd must hold no agent files, because Windows looks there for the program.
 * Exit codes above maxCode are failures.
 */
function git(cwd: string, args: string[], maxCode = 0, input = "") {
  return new Promise<{ code: number; out: Buffer }>((resolve, reject) => {
    const child = execFile("git", args, {
      cwd, encoding: "buffer", windowsHide: true, timeout: 30000, maxBuffer: MAX_SNAPSHOT_BYTES,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null", GIT_CEILING_DIRECTORIES: cwd },
    }, (err, out) => {
      if (!err) return resolve({ code: 0, out });
      if (typeof err.code === "number" && err.code > 0 && err.code <= maxCode) return resolve({ code: err.code, out });
      reject((err as NodeJS.ErrnoException).code === "ENOENT" ? new GitMissing("Merging concurrent edits requires git on PATH.") :
        Error("Git failed in a task workspace (" + (err.code ?? err.signal ?? "unknown") + ")."));
    });
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(input);
  });
}

// Git's standalone line merge preserves bytes, including CRLF and an absent final newline.
// Only fixed names and flags reach git. No repository, ambient Git environment or shell.
async function mergeText(dir: string, main: Buffer, base: Buffer, task: Buffer) {
  if ([main, base, task].some(b => b.includes(0) || !isUtf8(b))) return "binary edits";
  const cwd = await fs.mkdtemp(path.join(dir, "lines-"));
  try {
    await Promise.all([main, base, task].map((b, i) => fs.writeFile(path.join(cwd, String(i)), b)));
    const { code, out } = await git(cwd, ["merge-file", "-p", "--diff3", "0", "1", "2"], 127);
    if (!code) return out;
    const line = out.subarray(0, 1024 * 1024).toString().split("\n").findIndex(s => s === "<<<<<<< 0") + 1;
    return line ? "overlapping edits near line " + line : "overlapping edits beyond preview";
  } finally { await fs.rm(cwd, { recursive: true, force: true }); }
}

async function directory(runtime: ExecutionRuntime, id: string) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw Error("Invalid task copy ID.");
  const dir = path.join(await fs.realpath(tmpdir()), "bb-task-" + id);
  if (inside(runtime.root, dir) || inside(dir, runtime.root)) throw Error("Task storage must be outside the execution root.");
  return dir;
}

function owner(sw: SwarmRecord, task: TaskRecord, main: Workspace) {
  return sha256(JSON.stringify([sw.swarm_id, task.task_id, sw.checkpoint_path, main.root]));
}

export class TaskCopy {
  readonly ws: Workspace;
  private constructor(private dir: string, readonly main: Workspace, runtime: ExecutionRuntime, private reports: string[]) {
    this.ws = new Workspace(path.join(dir, "work"), runtime.commands, true, runtime.container, path.join(main.root, "node_modules"));
  }

  static async open(runtime: ExecutionRuntime, sw: SwarmRecord, task: TaskRecord, save: () => void) {
    const main = runtime.workspace(sw.execution!.workspace);
    const id = task.copy_id ?? randomUUID();
    const dir = await directory(runtime, id);
    const copy = new TaskCopy(dir, main, runtime,
      // Every check writes its own report, so a task's copy of one is never work.
      (sw.blackboard.plan?.gates ?? []).flatMap(g => g.check?.type === "command" && g.check.report ? [relativeSegments(g.check.report.path).join("/")] : []));
    if (!task.copy_id) {
      await fs.mkdir(dir, { mode: 0o700 });
      await fs.writeFile(path.join(dir, "owner"), owner(sw, task, main), durable);
      task.copy_id = id;
      save();
      await main.exclusive(async () => {
        if (Object.values(sw.tasks).some(t => t.pending_merge)) throw Error("Resume the interrupted workspace merge first.");
        await fs.mkdir(copy.ws.root);
        const base = await scan(main.root, dir);
        await fs.writeFile(path.join(dir, "base"), JSON.stringify([...base]), durable);
        const modules = path.join(main.root, "node_modules");
        if ((await exists(modules))?.isDirectory())
          await fs.symlink(modules, path.join(copy.ws.root, "node_modules"), "junction");
      });
    }
    await verify(dir, owner(sw, task, main));
    if (await fs.realpath(copy.ws.root) !== copy.ws.root) throw Error("Invalid task workspace.");
    return copy;
  }

  /**
   * Paths excluded by the .gitignore files in the base snapshot, such as coverage and build output.
   * The snapshot never changes, so acceptance merges exactly what was reviewed.
   */
  private async ignored(base: Index, paths: string[]): Promise<Set<string>> {
    const rules = [...base].filter(([file]) => path.posix.basename(file) === ".gitignore");
    if (!paths.length || !rules.length) return new Set();
    const cwd = await fs.mkdtemp(path.join(this.dir, "ignore-"));
    const repo = path.join(cwd, "git"), tree = path.join(cwd, "tree");
    try {
      await fs.mkdir(tree);
      for (const [file, hash] of rules) {
        await fs.mkdir(path.dirname(path.join(tree, file)), { recursive: true });
        await fs.writeFile(path.join(tree, file), await regular(path.join(this.dir, hash), hash));
      }
      await git(cwd, ["init", "-q", "--bare", "--template=", repo]);
      const { out } = await git(cwd, ["--git-dir=" + repo, "--work-tree=" + tree, "-c", "core.excludesFile=", "-C", tree,
        "check-ignore", "--no-index", "-z", "--stdin"], 1, paths.join("\0") + "\0");
      return new Set(out.toString().split("\0").filter(Boolean));
    } catch (e) {
      if (e instanceof GitMissing) return new Set(); // Without git, every changed file merges.
      throw e;
    } finally { await fs.rm(cwd, { recursive: true, force: true, maxRetries: 3 }); }
  }

  /** What reviewers read. Bounded, and never used for the merge itself. */
  private async diff({ base, current, paths }: { base: Index; current: Index; paths: string[] }) {
    const cwd = await fs.mkdtemp(path.join(this.dir, "diff-"));
    try {
      const put = async (side: string, file: string, source: string, hash: string) => {
        const data = await regular(source, hash);
        const dest = path.join(cwd, side, file);
        await fs.mkdir(path.dirname(dest), { recursive: true });
        // Redact before diffing, because line prefixes can hide a secret from the patterns.
        await fs.writeFile(dest, data.length > MAX_DIFFED_FILE ? "(file too large to show)\n" + hash + "\n" :
          data.includes(0) || !isUtf8(data) ? data : redactSecrets(data.toString()));
      };
      await Promise.all(["before", "after"].map(side => fs.mkdir(path.join(cwd, side))));
      for (const file of paths.slice(0, MAX_PATHS)) {
        const [old, now] = [base.get(file), current.get(file)];
        if (old) await put("before", file, path.join(this.dir, old), old);
        if (now) await put("after", file, path.join(this.ws.root, file), now);
      }
      const { out } = await git(cwd, ["diff", "--no-index", "--no-color", "--no-ext-diff", "--no-textconv", "--no-prefix", "before", "after"], 1);
      const text = redactSecrets(out.toString());
      return text.length > MAX_DIFF_CHARS ? text.slice(0, MAX_DIFF_CHARS) + "\n(diff cut, " + (text.length - MAX_DIFF_CHARS) + " more characters)" : text;
    } catch (e) { return e instanceof GitMissing ? "(no diff: git is not on PATH)" : "(no diff: git failed)"; }
    finally { await fs.rm(cwd, { recursive: true, force: true, maxRetries: 3 }); }
  }

  async changes() {
    const base: Index = new Map(JSON.parse((await regular(path.join(this.dir, "base"))).toString()));
    for (const hash of base.values()) if (!/^[a-f0-9]{64}$/.test(hash)) throw Error("Invalid base hash.");
    const current = await scan(this.ws.root);
    const changed = [...new Set([...base.keys(), ...current.keys()])].filter(p => base.get(p) !== current.get(p)).sort();
    const skip = await this.ignored(base, changed);
    // "base" exists, so finding "BASE" means this disk ignores case.
    const fold = await exists(path.join(this.dir, "BASE")) ? (s: string) => s.toLowerCase() : (s: string) => s;
    const reports = new Set(this.reports.map(fold));
    for (const file of changed) if (reports.has(fold(file))) skip.add(file);
    const paths = changed.filter(p => !skip.has(p));
    const ignored = changed.filter(p => skip.has(p));
    const digest = sha256(JSON.stringify(paths.map(p => [p, base.get(p), current.get(p)])));
    return { base, current, paths, ignored, digest };
  }

  async summary() {
    const changes = await this.changes();
    const { paths, ignored, digest } = changes;
    const show = (list: string[], max: number) => list.slice(0, max).map(p => redactSecrets(p).slice(0, 240));
    return { paths: show(paths, MAX_PATHS), omitted: Math.max(0, paths.length - MAX_PATHS), digest,
      ...(ignored.length ? { not_merged: { count: ignored.length, paths: show(ignored, 8) } } : {}),
      untrusted_diff: paths.length ? await this.diff(changes) : undefined };
  }

  /** The caller holds main.exclusive throughout planning and installation. */
  async merge(task: TaskRecord, changes: Awaited<ReturnType<TaskCopy["changes"]>> | undefined,
      prepare: (digest: string) => void, check: () => void) {
    const conflicts: string[] = [];
    const edits: Edit[] = [];
    if (!task.pending_merge) {
      const { base, current, paths, digest } = changes!;
      if (digest !== task.workspace_changes?.digest) throw Error("Task files changed after submission.");
      for (const file of paths) {
        const dest = await target(this.main.root, file);
        const stat = await exists(dest);
        if (stat && !stat.isFile()) {
          conflicts.push(redactSecrets(file).slice(0, 240) + " (file versus directory)");
          continue;
        }
        const main = stat && await regular(dest);
        const before = main && await hashFile(main);
        const original = base.get(file);
        let after = current.get(file);
        if (before === after) {
          edits.push({ file, before, after, mode: 0 });
          continue;
        }
        let output: Buffer | undefined = after ? await regular(path.join(this.ws.root, file), after) : undefined;
        if (before !== original) {
          const result = !original ? "both created" : !main || !output ? "delete versus edit" :
            await mergeText(this.dir, main, await regular(path.join(this.dir, original), original), output);
          if (typeof result === "string") {
            conflicts.push(redactSecrets(file).slice(0, 240) + " (" + result + ")");
            continue;
          }
          output = result;
          after = await hashFile(result);
        }
        if (after && output) {
          const blob = path.join(this.dir, after);
          if (!await exists(blob)) {
            const temp = path.join(this.dir, randomUUID());
            await fs.writeFile(temp, output, durable);
            await fs.rename(temp, blob);
          } else await regular(blob, after);
        }
        edits.push({ file, before, after, mode: (stat?.mode ?? (await fs.stat(path.join(this.ws.root, file))).mode) & 0o777 });
      }
      if (conflicts.length) return conflicts.slice(0, 12);
      for (const [index, edit] of edits.entries()) {
        const prefix = this.prefix(path.join(this.main.root, edit.file), index);
        if (await exists(prefix + ".old") || await exists(prefix + ".new"))
          throw Error("Temporary merge path already exists.");
      }
      const plan = JSON.stringify(edits);
      const key = sha256(plan);
      const manifest = path.join(this.dir, "plan-" + key);
      // A prior process may have stopped midway through writing an uncommitted plan.
      if (await exists(manifest)) await fs.unlink(manifest);
      await fs.writeFile(manifest, plan, durable);
      check();
      prepare(key);
    } else {
      const key = task.pending_merge;
      if (!/^[a-f0-9]{64}$/.test(key)) throw Error("Invalid merge identifier.");
      const plan = await regular(path.join(this.dir, "plan-" + key), key);
      for (const edit of JSON.parse(plan.toString())) {
        if ([edit.before, edit.after].some(hash => hash !== undefined && !/^[a-f0-9]{64}$/.test(hash)))
          throw Error("Invalid merge file hash.");
        // Validate previously installed files before doing any more work.
        const dest = await target(this.main.root, edit.file);
        const prefix = this.prefix(dest, edits.length);
        if (!await exists(prefix + ".new") && !await exists(prefix + ".old")) {
          const done = await exists(path.join(this.dir, "done-" + edits.length));
          const expected = done ? edit.after : edit.before;
          if ((await exists(dest) ? await hashFile(await regular(dest)) : undefined) !== expected)
            throw Error("Main changed during interrupted merge: " + redactSecrets(edit.file));
        }
        edits.push(edit);
      }
    }
    if (await fs.realpath(this.main.root) !== this.main.root) throw Error("Main workspace root changed.");
    for (const [i, edit] of edits.entries()) await this.apply(edit, i, check);
    for (const { file, after } of edits) {
      const dest = await target(this.main.root, file);
      if ((await exists(dest) ? await hashFile(await regular(dest)) : undefined) !== after)
        throw Error("Main changed during merge. Restore the expected file before resuming: " + redactSecrets(file));
    }
    return [];
  }

  private prefix(dest: string, index: number) {
    return path.join(path.dirname(dest), "." + path.basename(this.dir) + "-" + index);
  }

  // Claim the old file by rename, verify it, then install by exclusive link.
  // A concurrent creator wins. A receipt prevents replay over a later deletion.
  private async apply({ file, before, after, mode }: Edit, index: number, check: () => void) {
    if (before === after) return;
    const dest = await target(this.main.root, file);
    const receipt = path.join(this.dir, "done-" + index);
    const prefix = this.prefix(dest, index);
    const backup = prefix + ".old", staged = prefix + ".new";
    const changed = () => Error("Main changed during merge. Check " + redactSecrets(file) + " and its task backup before resuming.");
    if (!await exists(receipt)) {
      check();
      await fs.mkdir(path.dirname(dest), { recursive: true });
      if (after && await exists(staged) && !(await exists(backup)) && (await fs.lstat(staged)).nlink === 1) {
        // A crash may have interrupted staging before the old file moved.
        await fs.unlink(staged);
      }
      if (after && !await exists(staged)) {
        const data = await regular(path.join(this.dir, after), after);
        await fs.writeFile(staged, data, { ...durable, mode });
      }
      if (before && !await exists(backup)) {
        if (!await exists(dest) || await hashFile(await regular(dest)) !== before) throw changed();
        check();
        await fs.rename(dest, backup);
      }
      if (before && await hashFile(await regular(backup)) !== before) {
        if (!await exists(dest)) await fs.link(backup, dest);
        throw changed();
      }
      if (after) {
        const info = await fs.lstat(staged);
        const live = await exists(dest);
        if (live) {
          if (live.ino !== info.ino || live.dev !== info.dev) throw changed();
        } else {
          await regular(staged, after);
          check();
          await fs.link(staged, dest);
        }
      } else if (await exists(dest)) throw changed();
      await fs.writeFile(receipt, "", durable);
    }
    if (after && await exists(staged)) await fs.unlink(staged);
    if (before && await exists(backup)) {
      await regular(backup, before);
      await fs.unlink(backup);
    }
  }
}

async function verify(dir: string, expected: string) {
  if (await fs.realpath(dir) !== dir || (await regular(path.join(dir, "owner"))).toString() !== expected ||
      await exists(path.join(dir, "running"))) throw Error("Task copy is unverified or a command may still be running.");
}

export async function discard(runtime: ExecutionRuntime, sw: SwarmRecord, task: TaskRecord, id: string) {
  const dir = await directory(runtime, id);
  await verify(dir, owner(sw, task, runtime.workspace(sw.execution!.workspace)));
  // A late command start and cleanup must not both win after a same-process resume.
  await fs.writeFile(path.join(dir, "running"), "", durable);
  // Node rm unlinks symlinks and junctions, including the dependency link.
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
}
