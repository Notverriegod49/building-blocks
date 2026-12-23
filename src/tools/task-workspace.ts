import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { isUtf8 } from "node:buffer";
import fs from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { redactSecrets } from "../security.js";
import type { SwarmRecord, TaskRecord } from "../types.js";
import { ExecutionRuntime, Workspace, inside, isProtected, relativeSegments, sha256,
  MAX_SNAPSHOT_BYTES, MAX_SNAPSHOT_FILES } from "./workspace.js";

type Index = Map<string, string>;
type Edit = { file: string; before?: string; after?: string; mode: number };
const exists = async (file: string) => fs.lstat(file).catch(e => {
  if (e.code !== "ENOENT") throw e;
  return undefined;
});
const skip = (name: string) => isProtected(name) || /^(node_modules|\.env(\..*)?|\.building-blocks-checkpoints)$/i.test(name);
const durable = { flag: "wx", flush: true } as const;

async function regular(file: string, hash?: string) {
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_SNAPSHOT_BYTES) throw Error("Unsafe or oversized workspace file.");
  const data = await fs.readFile(file);
  if (hash && sha256(data) !== hash) throw Error("Workspace file changed during merge.");
  return data;
}

// No aliases, including short names, are allowed in a merge plan.
async function target(root: string, file: string) {
  const parts = relativeSegments(file);
  if (!file || parts.join("/") !== file || parts.some(skip)) throw Error("Invalid task file name.");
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
  const files: Index = new Map();
  let size = 0;
  async function visit(prefix: string) {
    for (const entry of await fs.readdir(path.join(root, prefix), { withFileTypes: true })) {
      if (skip(entry.name)) continue;
      const file = prefix + entry.name;
      if (relativeSegments(file).join("/") !== file) throw Error("Unsupported task path.");
      const source = path.join(root, file);
      const stat = await fs.lstat(source);
      if (stat.isDirectory()) {
        if (copy) await fs.mkdir(path.join(copy, "work", file));
        await visit(file + "/");
        continue;
      }
      if (!stat.isFile() || stat.nlink !== 1) throw Error("Task workspaces require regular files and directories. Remove links.");
      if (files.size >= MAX_SNAPSHOT_FILES || (size += stat.size) > MAX_SNAPSHOT_BYTES)
        throw Error("Task workspace exceeds 20,000 files or 256 MiB.");
      const data = await regular(source);
      const hash = sha256(data);
      files.set(file, hash);
      if (copy) {
        const blob = path.join(copy, hash);
        if (!await exists(blob)) await fs.writeFile(blob, data, { flag: "wx" });
        const dest = path.join(copy, "work", file);
        await fs.copyFile(blob, dest, fs.constants.COPYFILE_FICLONE | fs.constants.COPYFILE_EXCL);
        await fs.chmod(dest, stat.mode & 0o777);
      }
    }
  }
  await visit("");
  return files;
}

// Git's standalone line merge preserves bytes, including CRLF and an absent final newline.
// Only fixed names and flags reach git. No repository, ambient Git environment or shell.
async function mergeText(dir: string, main: Buffer, base: Buffer, task: Buffer) {
  if ([main, base, task].some(b => b.includes(0) || !isUtf8(b))) return "binary edits";
  const cwd = await fs.mkdtemp(path.join(dir, "lines-"));
  try {
    await Promise.all([main, base, task].map((b, i) => fs.writeFile(path.join(cwd, String(i)), b)));
    return await new Promise<Buffer | string>((resolve, reject) => {
      execFile("git", ["merge-file", "-p", "--diff3", "0", "1", "2"], {
        cwd, encoding: "buffer", windowsHide: true, timeout: 30000, maxBuffer: MAX_SNAPSHOT_BYTES,
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null", GIT_CEILING_DIRECTORIES: dir },
      }, (err, out) => {
        if (!err) return resolve(out);
        if (typeof err.code !== "number" || err.code < 1 || err.code > 127)
          return reject(Error("Three-way text merge requires git merge-file on PATH."));
        const line = out.toString().split("\n").findIndex(s => s === "<<<<<<< 0") + 1;
        resolve("overlapping edits near line " + Math.max(1, line));
      });
    });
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
  private constructor(private dir: string, readonly main: Workspace, runtime: ExecutionRuntime) {
    this.ws = new Workspace(path.join(dir, "work"), runtime.commands, true);
  }

  static async open(runtime: ExecutionRuntime, sw: SwarmRecord, task: TaskRecord, save: () => void) {
    const main = runtime.workspace(sw.execution!.workspace);
    const id = task.copy_id ?? randomUUID();
    const dir = await directory(runtime, id);
    const copy = new TaskCopy(dir, main, runtime);
    if (!task.copy_id) {
      await fs.mkdir(dir, { mode: 0o700 });
      await fs.writeFile(path.join(dir, "owner"), owner(sw, task, main), durable);
      task.copy_id = id;
      save();
      await main.exclusive(async () => {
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

  private async changes() {
    const base: Index = new Map(JSON.parse((await regular(path.join(this.dir, "base"))).toString()));
    const current = await scan(this.ws.root);
    const paths = [...new Set([...base.keys(), ...current.keys()])].filter(p => base.get(p) !== current.get(p)).sort();
    const digest = sha256(JSON.stringify(paths.map(p => [p, base.get(p), current.get(p)])));
    return { base, current, paths, digest };
  }

  async summary() {
    const { paths, digest } = await this.changes();
    return { paths: paths.slice(0, 64).map(p => redactSecrets(p).slice(0, 240)), omitted: Math.max(0, paths.length - 64), digest };
  }

  /** Caller holds main.exclusive through acceptance and its checkpoint. */
  async merge(task: TaskRecord, prepare: (digest: string) => void, check: () => void) {
    const conflicts: string[] = [];
    const edits: Edit[] = [];
    if (!task.pending_merge) {
      const { base, current, paths, digest } = await this.changes();
      if (digest !== task.workspace_changes?.digest) throw Error("Task files changed after submission.");
      for (const file of paths) {
        const dest = await target(this.main.root, file);
        const stat = await exists(dest);
        const main = stat && await regular(dest);
        const before = main && sha256(main);
        const original = base.get(file);
        let after = current.get(file);
        let output: Buffer | undefined = after ? await regular(path.join(this.ws.root, file), after) : undefined;
        if (before !== original && before !== after) {
          const result = !original ? "both created" : !main || !output ? "delete versus edit" :
            await mergeText(this.dir, main, await regular(path.join(this.dir, original), original), output);
          if (typeof result === "string") {
            conflicts.push(redactSecrets(file).slice(0, 240) + " (" + result + ")");
            continue;
          }
          output = result;
          after = sha256(result);
        }
        if (after && output && !await exists(path.join(this.dir, after)))
          await fs.writeFile(path.join(this.dir, after), output, durable);
        edits.push({ file, before, after, mode: (stat?.mode ?? (await fs.stat(path.join(this.ws.root, file))).mode) & 0o777 });
      }
      if (conflicts.length) return conflicts.slice(0, 12);
      const plan = JSON.stringify(edits);
      const key = sha256(plan);
      const manifest = path.join(this.dir, "plan-" + key);
      if (!await exists(manifest)) await fs.writeFile(manifest, plan, durable);
      check();
      prepare(key);
    } else {
      const key = task.pending_merge;
      if (!/^[a-f0-9]{64}$/.test(key)) throw Error("Invalid merge identifier.");
      const plan = await regular(path.join(this.dir, "plan-" + key), key);
      for (const edit of JSON.parse(plan.toString())) edits.push(edit);
    }
    for (const [i, edit] of edits.entries()) await this.apply(edit, i, check);
    for (const { file, after } of edits) {
      const dest = await target(this.main.root, file);
      if ((await exists(dest) ? sha256(await regular(dest)) : undefined) !== after)
        throw Error("Main changed during merge. Restore the expected file before resuming: " + redactSecrets(file));
    }
    return [];
  }

  // Claim the old file by rename, verify it, then install by exclusive link.
  // A concurrent creator wins. A receipt prevents replay over a later deletion.
  private async apply({ file, before, after, mode }: Edit, index: number, check: () => void) {
    if (before === after) return;
    const dest = await target(this.main.root, file);
    const receipt = path.join(this.dir, "done-" + index);
    const prefix = path.join(path.dirname(dest), "." + path.basename(this.dir) + "-" + index);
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
        if (!await exists(dest) || sha256(await regular(dest)) !== before) throw changed();
        check();
        await fs.rename(dest, backup);
      }
      if (before && sha256(await regular(backup)) !== before) {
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
    if (await exists(staged)) await fs.unlink(staged);
    if (await exists(backup)) {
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
  // Node rm unlinks symlinks and junctions, including the dependency link.
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
}
