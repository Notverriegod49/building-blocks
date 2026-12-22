import { spawn, type ChildProcess } from "node:child_process";
import { redactSecrets } from "../security.js";

/** Declared by the operator in the server config. Models choose a name, never an argument. */
export interface CommandSpec {
  argv: string[];
  description?: string;
  timeout_ms?: number;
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

function commandEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { CI: "1", NO_COLOR: "1" };
  for (const name of ENV_NAMES) if (process.env[name] !== undefined) env[name] = process.env[name];
  return env;
}

/** Longest wait for a stopped command to be confirmed gone. */
const STOP_GRACE_MS = 10_000;
/** Longest wait for output pipes to close after the command itself has ended. */
const DRAIN_MS = 2_000;

/** Kill the command and its descendants. Resolves to false when that can't be confirmed. */
function killTree(child: ChildProcess): Promise<boolean> {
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
export function runCommand(spec: CommandSpec, cwd: string, signal?: AbortSignal): Promise<CommandResult> {
  const started = Date.now();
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
      killed = killTree(child);
      deadline = setTimeout(() => finish(null, { still_running: true }), STOP_GRACE_MS);
    };
    const onAbort = () => stop("Command cancelled.");
    if (signal?.aborted) {
      return resolve({ ok: false, exit_code: null, duration_ms: 0, output: "", output_bytes: 0, error: "Command cancelled." });
    }
    let child: ChildProcess;
    try {
      child = spawn(spec.argv[0], spec.argv.slice(1), {
        cwd, env: commandEnv(), shell: false, windowsHide: true,
        detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e) {
      // Node refuses .cmd and .bat files on Windows without a shell.
      const error = `Command could not start: ${(e as NodeJS.ErrnoException).code ?? "unknown error"}`;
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
      if (!child.pid) finish(null, { error: `Command could not start: ${(e as NodeJS.ErrnoException).code ?? e.message}` });
    });
    child.once("close", (code) => void killed.then((ok) => finish(code, { still_running: !ok })));
    child.once("exit", (code) => {
      if (process.platform !== "win32") void killTree(child);
      // Something the command started still holds its output pipes open.
      drain = setTimeout(() => finish(code, { still_running: true }), DRAIN_MS);
    });
  });
}
