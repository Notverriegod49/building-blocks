import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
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
    // Podman copies the host's proxy settings, which can hold a password.
    ...(c.engine === "podman" ? ["--http-proxy=false"] : []),
    ...["CI=1", "NO_COLOR=1", "HOME=/tmp",
      // Docker takes them from its client config unless they are set.
      ...(c.network ? [] : ["HTTP_PROXY", "HTTPS_PROXY", "FTP_PROXY", "ALL_PROXY"].flatMap(p => [p + "=", p.toLowerCase() + "="])),
    ].flatMap(value => ["--env", value]),
    ...bind(root, "/workspace"),
    ...readonly.flatMap(m => bind(m.source, path.posix.join("/workspace", m.target), true)),
    "--workdir", "/workspace", "--entrypoint", argv[0], c.image, ...argv.slice(1)];
}

export const containerName = () => "bb-" + randomUUID();

/** Remove a container. False means the engine didn't confirm it is gone. */
export function removeContainer(engine: string, name: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  return new Promise(resolve => {
    execFile(engine, ["rm", "--force", name], { env, windowsHide: true, timeout: 8_000 }, (error, _out, stderr) =>
      resolve(!error || /no such container|no container with name/i.test(String(stderr))));
  });
}
