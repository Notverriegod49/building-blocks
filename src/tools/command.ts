import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { redactSecrets } from "../security.js";
import { CONTAINER_STOP_MS, containerArgs, containerCreated, containerName, findEngine, removeContainer, type ContainerSettings, type Mount } from "./container.js";

/** Declared by the operator in the server config. Models choose a name, never an argument, except files if accepts_files is set. */
export interface CommandSpec {
  argv: string[];
  description?: string;
  timeout_ms?: number;
  /** Lets a specialist run it on some files. Their checked workspace paths go after argv. */
  accepts_files?: boolean;
}

export interface CommandResult {
  ok: boolean;
  exit_code: number | null;
  duration_ms: number;
  /** Redacted tail of combined stdout and stderr. */
  output: string;
  output_bytes: number;
  error?: string;
  /** A process from this command could not be confirmed gone, so files may still change. */
  still_running?: true;
}

const MAX_OUTPUT = 32 * 1024;
export const DEFAULT_COMMAND_TIMEOUT_MS = 120_000;

// Provider keys and other ambient secrets must not reach model-written code.
const ENV_NAMES = ["PATH", "Path", "PATHEXT", "SystemRoot", "windir", "ComSpec", "TEMP", "TMP", "TMPDIR",
  "HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "LANG", "LC_ALL"];

/** How the engine's own client finds its service. None of these enter a container. */
const ENGINE_ENV_NAMES = ["DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG", "DOCKER_CERT_PATH", "DOCKER_TLS_VERIFY",
  "CONTAINER_HOST", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "DBUS_SESSION_BUS_ADDRESS", "ProgramData", "ProgramFiles", "SystemDrive"];

/** The variables programs need to run, plus the named ones. */
export function baseEnv(names: string[] = []): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { NO_COLOR: "1" };
  for (const name of [...ENV_NAMES, ...names]) if (process.env[name] !== undefined) env[name] = process.env[name];
  return env;
}

const commandEnv = (engine = false) => ({ CI: "1", ...baseEnv(engine ? ENGINE_ENV_NAMES : []) });

/** Longest wait for a stopped command to be confirmed gone. */
const STOP_GRACE_MS = 10_000;
/** Longest wait for output pipes to close after the command itself has ended. */
const DRAIN_MS = 2_000;

/** Kill the command and its descendants. Resolves to false when that can't be confirmed. */
export function killTree(child: ChildProcess): Promise<boolean> {
  if (!child.pid) return Promise.resolve(true);
  if (process.platform !== "win32") {
    // The child leads its own process group, so this also reaches its descendants.
    try { process.kill(-child.pid, "SIGKILL"); }
    catch (e) { return Promise.resolve((e as NodeJS.ErrnoException).code === "ESRCH"); }
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    const failed = () => { child.kill(); resolve(false); };
    spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true })
      .once("error", failed)
      // 128 means the process had already ended.
      .once("exit", (code) => code === 0 || code === 128 ? resolve(true) : failed());
  });
}

/** Run a fixed argv without a shell. Resolves for every outcome. */
export function runCommand(spec: CommandSpec, cwd: string, signal?: AbortSignal,
    container?: { settings: ContainerSettings; readonly: Mount[]; agentFolders: string[] }): Promise<CommandResult> {
  const started = Date.now();
  const name = container && containerName();
  const engine = container && findEngine(container.settings.engine, [cwd, ...container.agentFolders]);
  const env = commandEnv(Boolean(container));
  const idFile = name && path.join(tmpdir(), name + ".id");
  let argv = spec.argv;
  if (container) {
    if (!engine) return Promise.resolve({ ok: false, exit_code: null, duration_ms: 0, output: "", output_bytes: 0,
      error: `Command could not start: "${container.settings.engine}" was not found on PATH. It did not run outside a container.` });
    try {
      const [run, ...rest] = containerArgs(container.settings, name!, cwd, spec.argv, container.readonly);
      argv = [engine!, run, "--cidfile", idFile!, ...rest];
    }
    catch (e) { return Promise.resolve({ ok: false, exit_code: null, duration_ms: 0, output: "", output_bytes: 0, error: (e as Error).message }); }
  }
  // Ending the client doesn't end its container. Let the engine finish creating it, or it would appear after
  // the removal. Then end the client, so it can't start the container, and remove it.
  const kill = async (child: ChildProcess) => {
    if (idFile) await containerCreated(idFile, () => !child.pid || child.exitCode !== null || child.signalCode !== null);
    const gone = await killTree(child);
    return container ? await removeContainer(engine!, name!, env) && gone : gone;
  };
  const cannotStart = (code: string | undefined) => `Command could not start: ${code ?? "unknown error"}`;
  const timeout = spec.timeout_ms ?? DEFAULT_COMMAND_TIMEOUT_MS;
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    // Keep far more than is returned, so a secret cut at the start of the
    // capture window falls outside the redacted tail.
    const captureLimit = 1024 * 1024;
    let kept = 0;
    let bytes = 0;
    let stopped: string | undefined;
    let settled = false;
    let killed: Promise<boolean> = Promise.resolve(true);
    let drain: NodeJS.Timeout | undefined;
    let deadline: NodeJS.Timeout | undefined;
    const finish = (exit_code: number | null, opts: { error?: string; still_running?: boolean } = {}) => {
      if (settled) return;
      settled = true;
      for (const t of [timer, drain, deadline]) clearTimeout(t);
      signal?.removeEventListener("abort", onAbort);
      if (idFile) fs.rm(idFile, { force: true }, () => undefined);
      child.stdout?.destroy();
      child.stderr?.destroy();
      if (opts.still_running) child.unref();
      const reason = [stopped, opts.error, opts.still_running ? "A process it started may still be running." : undefined].filter(Boolean).join(" ");
      resolve({
        ok: exit_code === 0 && !reason,
        exit_code, duration_ms: Date.now() - started, output_bytes: bytes,
        output: Buffer.from(redactSecrets(Buffer.concat(chunks).toString("utf8"))).subarray(-MAX_OUTPUT).toString("utf8"),
        ...(reason ? { error: reason } : {}),
        ...(opts.still_running ? { still_running: true } : {}),
      });
    };
    const stop = (reason: string) => {
      if (stopped) return;
      stopped = reason;
      if (container) clearTimeout(drain); // Removal has its own time limit.
      killed = kill(child).catch(() => false);
      deadline = setTimeout(() => finish(null, { still_running: true }), container ? CONTAINER_STOP_MS : STOP_GRACE_MS);
    };
    const onAbort = () => stop("Command cancelled.");
    if (signal?.aborted) {
      return resolve({ ok: false, exit_code: null, duration_ms: 0, output: "", output_bytes: 0, error: "Command cancelled." });
    }
    let child: ChildProcess;
    try {
      child = spawn(argv[0], argv.slice(1), {
        cwd: engine ? path.dirname(engine) : cwd, env, shell: false, windowsHide: true,
        detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e) {
      // Node refuses .cmd and .bat files on Windows without a shell.
      const error = cannotStart((e as NodeJS.ErrnoException).code);
      return resolve({ ok: false, exit_code: null, duration_ms: 0, output: "", output_bytes: 0, error });
    }
    const timer = setTimeout(() => stop(`Command timed out after ${timeout}ms.`), timeout);
    signal?.addEventListener("abort", onAbort, { once: true });
    const collect = (chunk: Buffer) => {
      bytes += chunk.length;
      kept += chunk.length;
      chunks.push(chunk);
      while (kept - chunks[0].length >= captureLimit) kept -= chunks.shift()!.length;
    };
    child.stdout!.on("data", collect);
    child.stderr!.on("data", collect);
    child.once("error", (e) => {
      // Later errors, such as a failed kill, are covered by the stop deadline.
      if (!child.pid) finish(null, { error: cannotStart((e as NodeJS.ErrnoException).code ?? e.message) });
    });
    child.once("close", (code) => {
      // Engines exit with 125 when they fail, and may have lost touch with a container that still runs.
      // The command itself can also exit with 125, which looks the same from here.
      const failed = container && !stopped && (code === 125 || code === null);
      if (failed) {
        // One removal decides the result. A timeout or cancellation must not start another.
        for (const t of [timer, drain]) clearTimeout(t);
        signal?.removeEventListener("abort", onAbort);
        killed = removeContainer(engine!, name!, env);
      }
      void killed.then((ok) => finish(code, { still_running: !ok,
        ...(failed ? { error: code === 125 ? "Exit code 125 means the container engine failed, unless the command itself exits with 125." : "The container engine's client ended early." } : {}) }));
    });
    child.once("exit", (code) => {
      if (process.platform !== "win32") void killTree(child);
      // Removing a stopped container can outlast the drain. The stop deadline covers it.
      if (container && stopped) return;
      // Something the command started still holds its output pipes open.
      drain = setTimeout(() => finish(code, { still_running: true }), DRAIN_MS);
    });
  });
}
