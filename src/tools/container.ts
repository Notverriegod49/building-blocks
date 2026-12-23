import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** Operator-owned, like the commands it applies to. Never accepted from a tool call. */
export interface ContainerConfig {
  /** Image that holds the tools your commands need. It must already be on this machine. */
  image: string;
  engine?: "docker" | "podman";
  /** Off by default, so model-written code can't send data out. */
  network?: boolean;
  /** For example "2g". */
  memory?: string;
  cpus?: number;
  pids?: number;
  /** User inside the container, for example "0:0" for a rootless Docker daemon. */
  user?: string;
}
export const inside = (parent: string, child: string) => {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith(`..${path.sep}`) && rel !== ".." && !path.isAbsolute(rel));
};

export type ContainerSettings = Required<Omit<ContainerConfig, "user">> & Pick<ContainerConfig, "user">;

const KEYS = ["image", "engine", "network", "memory", "cpus", "pids", "user"];

export function containerSettings(input: unknown): ContainerSettings {
  const fail = (message: string): never => { throw new Error(`execution.container${message}`); };
  if (!input || typeof input !== "object" || Array.isArray(input)) fail(" must be an object.");
  const c = input as ContainerConfig;
  // A typo must not silently turn a limit off.
  for (const key of Object.keys(c)) if (!KEYS.includes(key)) fail(` has an unknown setting "${key}". Available: ${KEYS.join(", ")}.`);
  // A leading dash would be read as an option of the engine.
  if (typeof c.image !== "string" || !/^[a-z0-9][\w./:@-]{0,254}$/i.test(c.image)) fail(".image must be an image name.");
  const { image, engine = "docker", network = false, memory = "2g", cpus = 2, pids = 512, user } = c;
  if (engine !== "docker" && engine !== "podman") fail('.engine must be "docker" or "podman".');
  if (typeof network !== "boolean") fail(".network must be true or false.");
  if (typeof memory !== "string" || !/^[1-9]\d{0,6}[mg]$/.test(memory)) fail('.memory must look like "512m" or "2g".');
  if (typeof cpus !== "number" || !(cpus > 0 && cpus <= 1024)) fail(".cpus must be between 0 and 1024.");
  if (!Number.isSafeInteger(pids) || pids < 1 || pids > 1_000_000) fail(".pids must be a whole number from 1 to 1000000.");
  if (user !== undefined && (typeof user !== "string" || !/^\d{1,10}(:\d{1,10})?$/.test(user))) fail('.user must look like "1000:1000".');
  return { image, engine, network, memory, cpus, pids, user };
}

export interface Mount { source: string; target: string }

function bind(source: string, target: string, readonly = false) {
  // The engine reads this as comma-separated values.
  if (/[",\r\n]/.test(source + target)) throw new Error("Commands can't use a container here, because a path contains a comma, quote or line break.");
  return ["--mount", `type=bind,source=${source},target=${target}${readonly ? ",readonly" : ""}`];
}

/** Arguments that run argv against the workspace and nothing else on this machine. */
export function containerArgs(c: ContainerSettings, name: string, root: string, argv: string[], readonly: Mount[],
    ids = process.platform === "win32" ? undefined : { uid: process.getuid!(), gid: process.getgid!() }): string[] {
  const user = c.user ?? (ids && `${ids.uid}:${ids.gid}`);
  return ["run", "--rm", "--init", "--name", name, "--pull", "never",
    "--network", c.network ? "bridge" : "none",
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--read-only",
    "--memory", c.memory, "--memory-swap", c.memory, "--cpus", String(c.cpus), "--pids-limit", String(c.pids),
    "--tmpfs", "/tmp:rw,exec,nosuid,nodev,size=1g",
    ...(user ? ["--user", user] : []),
    // Files a rootless Podman container writes must belong to the person running the server.
    ...(c.engine === "podman" && user && ids?.uid ? ["--userns", "keep-id"] : []),
    // Podman copies the host's proxy settings. Like Docker's, they can hold a password.
    ...(c.engine === "podman" ? ["--http-proxy=false"] : []),
    ...["CI=1", "NO_COLOR=1", "HOME=/tmp",
      // Docker takes them from its client config unless they are set.
      ...["HTTP_PROXY", "HTTPS_PROXY", "FTP_PROXY", "ALL_PROXY", "NO_PROXY"].flatMap(p => [p + "=", p.toLowerCase() + "="]),
    ].flatMap(value => ["--env", value]),
    ...bind(root, "/workspace"),
    ...readonly.flatMap(m => bind(m.source, path.posix.join("/workspace", m.target), true)),
    "--workdir", "/workspace", "--entrypoint", argv[0], c.image, ...argv.slice(1)];
}

/** Wait until the engine has written the container's ID, or its client has ended. */
export async function containerCreated(idFile: string, ended: () => boolean): Promise<void> {
  for (const deadline = Date.now() + CREATE_MS; Date.now() < deadline && !ended();) {
    try { if (fs.statSync(idFile).size) return; } catch { /* Not written yet, or unreadable. The time limit covers both. */ }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

const CREATE_MS = 8_000;
/** Longest stop: creating, removing and a margin. */
export const CONTAINER_STOP_MS = 20_000;
/** Shorter than the time a stopped command gets, so the result still counts. */
const REMOVE_MS = 8_000;

export const containerName = () => "bb-" + randomUUID();

/**
 * Find the engine in an absolute PATH folder, but never in a folder agents can
 * write to. Windows would otherwise look in the working directory first, where
 * an agent could have put a program with the same name.
 */
export function findEngine(engine: string, agentFolders: string[], PATH = process.env.PATH ?? ""): string | undefined {
  const reachable = (file: string) => agentFolders.some(folder => inside(folder, file));
  for (const dir of PATH.split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const file = path.join(dir, process.platform === "win32" ? engine + ".exe" : engine);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      // Return the name as found, because some programs act on the name they were started with.
      if (fs.statSync(file).isFile() && !reachable(file) && !reachable(fs.realpathSync.native(file))) return file;
    } catch { /* Not in this folder. */ }
  }
  return undefined;
}

/**
 * Remove a container once its client has ended. False means the engine didn't
 * confirm it is gone. The client asks for a container and only then starts it,
 * so one that doesn't exist yet can never start. Callers wait for it to be
 * created first. If that takes too long, a container that never ran can stay
 * behind. Errors are tried again, because the
 * engine reports one while it is already removing the container itself.
 */
export async function removeContainer(engine: string, name: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  const deadline = Date.now() + REMOVE_MS;
  const remove = () => new Promise<"removed" | "absent" | "failed">(resolve => {
    execFile(engine, ["rm", "--force", name], { cwd: path.dirname(engine), env, windowsHide: true, timeout: Math.max(1, Math.min(4_000, deadline - Date.now())) }, (error, _out, stderr) =>
      // Podman succeeds without an ID when there is nothing to remove.
      resolve(error ? /no such container|no container with/i.test(String(stderr)) ? "absent" : "failed" : String(_out).trim() ? "removed" : "absent"));
  });
  for (let absent = 0; ;) {
    const result = await remove();
    if (result === "removed" || (result === "absent" && ++absent === 2)) return true;
    const wait = result === "absent" ? 1_000 : 250;
    if (Date.now() + wait >= deadline) return false;
    await new Promise(resolve => setTimeout(resolve, wait));
  }
}
