import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { redactData, redactSecrets } from "../security.js";
import type { SwarmRecord } from "../types.js";
import type { Activities } from "../swarm/activity.js";
import { DeltaRecord } from "./delta.js";
import { panelRecord } from "./panel.js";
import { processView } from "./process.js";

/** "link" serves the page without opening it. */
export type ViewerMode = "open" | "link" | "off";

export interface LiveViewerOptions {
  mode: ViewerMode;
  /** Opens a URL on the user's screen. Replaced in tests. */
  open?: (url: string) => void;
  /** How long a chat client gets to show its panel before the browser opens instead. */
  panelWaitMs?: number;
  log?: (message: string) => void;
}

interface Swarms {
  getSwarm(id: string): SwarmRecord;
  listSwarms(): string[];
  /** What agents are doing right now, for swarms that run in this process. */
  activities?(id: string): Activities | undefined;
}

/** Same depth from src/viewer and dist/viewer. */
const PAGE = fileURLToPath(new URL("../../viewer/index.html", import.meta.url));
const MIN_PUSH_MS = 250;
/** Records kept for comparison. Pages and panels follow one swarm each, so older ones are rarely needed again. */
const MAX_RECORDS = 4;
/** A new page needs a moment to connect. Don't open a second one meanwhile. */
const OPENING_MS = 15_000;
const TITLE_CHARS = 120;
/** Panels ask at least this often while visible. */
const PANEL_ACTIVE_MS = 15_000;

/** Desktop variables only. A browser started here would otherwise inherit provider keys. */
const BROWSER_ENV = ["PATH", "Path", "PATHEXT", "SystemRoot", "windir", "SystemDrive", "ComSpec", "TEMP", "TMP", "TMPDIR",
  "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "USERNAME", "USER", "LOGNAME", "LOCALAPPDATA", "APPDATA", "ProgramData", "ProgramFiles",
  "ProgramFiles(x86)", "ProgramW6432", "LANG", "LC_ALL", "DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "BROWSER",
  "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "XDG_CONFIG_DIRS", "XDG_DATA_HOME", "XDG_DATA_DIRS",
  "XDG_CURRENT_DESKTOP", "XDG_SESSION_TYPE", "DESKTOP_SESSION", "WSL_DISTRO_NAME", "WSL_INTEROP"];

/** Reads BUILDING_BLOCKS_VIEWER. Without a screen to open the page on, "open" becomes "link". */
export function viewerMode(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): ViewerMode {
  const value = (env.BUILDING_BLOCKS_VIEWER ?? "").trim().toLowerCase() || "open";
  if (value !== "open" && value !== "link" && value !== "off") {
    throw new Error('BUILDING_BLOCKS_VIEWER must be "open", "link" or "off".');
  }
  if (value !== "open") return value;
  const remote = env.SSH_CONNECTION || env.SSH_TTY;
  const headless = platform !== "win32" && platform !== "darwin" && !env.DISPLAY && !env.WAYLAND_DISPLAY;
  return env.CI || remote || headless ? "link" : "open";
}

export function openInBrowser(url: string, log: (message: string) => void = () => {}): void {
  const [command, ...args] = process.platform === "win32"
    ? [path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "rundll32.exe"), "url.dll,FileProtocolHandler", url]
    : [process.platform === "darwin" ? "/usr/bin/open" : "xdg-open", url];
  const env: NodeJS.ProcessEnv = {};
  for (const name of BROWSER_ENV) if (process.env[name] !== undefined) env[name] = process.env[name];
  const child = spawn(command, args, { env, detached: true, stdio: "ignore", windowsHide: true });
  child.on("error", (e: NodeJS.ErrnoException) => log(`The swarm viewer could not open a browser (${e.code}).`));
  child.unref();
}

/** What the page shows, redacted. Leaves out the fields for prompts, reference texts and deliverables. Agents can still quote them in messages. */
export function viewerRecord(sw: SwarmRecord, activities?: Activities): unknown {
  const agent = <T extends { system_prompt?: string; review_prompt?: string }>(a: T | undefined) =>
    a && { ...a, system_prompt: undefined, review_prompt: undefined };
  const each = <T, R>(items: Record<string, T> | undefined, map: (item: T) => R) =>
    Object.fromEntries(Object.entries(items ?? {}).map(([key, item]) => [key, map(item)]));
  const { config, blackboard, final } = sw;
  return redactData({
    swarm_id: sw.swarm_id,
    request: sw.request,
    phase: sw.phase,
    config: {
      models: each(config.models, ({ provider, model }) => ({ provider, model })),
      model_bindings: config.model_bindings,
      budgets: config.budgets,
    },
    limits: sw.limits,
    classification: sw.classification,
    orchestrator: agent(sw.orchestrator),
    teams: each(sw.teams, team => ({ ...team, lead: agent(team.lead), specialists: team.specialists.map(agent), deliverable: undefined })),
    tasks: each(sw.tasks, task => ({
      task_id: task.task_id,
      agent_id: task.agent_id,
      team_id: task.team_id,
      status: task.status,
      resolved_alias: task.resolved_alias,
      produced_by: task.produced_by,
      reviews: task.reviews,
      created_at: task.created_at,
      updated_at: task.updated_at,
      completed_at: task.completed_at,
      spec: { objective: task.spec.objective, depends_on: task.spec.depends_on },
      // A custom output_schema can put the work in any field, so name the ones to send.
      // The page only asks whether there is a deliverable.
      raw_text: Boolean(task.raw_text),
      envelope: task.envelope && {
        status: task.envelope.status,
        self_check: task.envelope.self_check && { passed: task.envelope.self_check.passed, notes: task.envelope.self_check.notes },
        deliverable: Boolean(task.envelope.deliverable),
      },
    })),
    blackboard: {
      plan: blackboard.plan && { gates: blackboard.plan.gates },
      decisions: blackboard.decisions,
      issues: blackboard.issues,
      messages: blackboard.messages,
    },
    // The tool log says more about each call than its event does.
    events: sw.tool_log?.length ? sw.events.filter(event => event.type !== "tool_called") : sw.events,
    call_logs: sw.call_logs,
    // Which file, search or command, but never what was read, written or printed.
    tool_log: sw.tool_log?.map(({ detail, ...entry }) => ({ ...entry, detail: {
      path: detail?.path, query: detail?.query, command: detail?.command, exit_code: detail?.exit_code, given: detail?.given,
    } })),
    process: processView(sw, activities),
    final: final && {
      status: final.status,
      gate_results: final.gate_results,
      usage: final.usage,
      created_at: final.created_at,
      team_deliverables: final.team_deliverables.map(team => ({
        team_id: team.team_id, artifacts: team.artifacts.map(({ task_id }) => ({ task_id })),
      })),
    },
    updates: sw.updates,
    artifacts: each(sw.artifacts, artifact => ({ ...artifact, deliverable: undefined })),
    budget_snapshot: sw.budget_snapshot,
    schema_version: sw.schema_version,
    created_at: sw.created_at,
    updated_at: sw.updated_at,
    recovered_at: sw.recovered_at,
  });
}

/**
 * Shows this server's swarms in the bundled viewer page, on a loopback address
 * that only someone with the link can read. Read-only. Nothing here may stop
 * or slow a swarm, so records are built only while a page is asking for them.
 */
export class LiveViewer {
  private readonly token = crypto.randomBytes(32).toString("base64url");
  /** Swarm ID to the number of its latest change. Numbers never repeat, even if an ID comes back. */
  private readonly versions = new Map<string, number>();
  private revision = 0;
  /** What was last sent for each swarm, to pages and to panels. */
  private readonly sent = { page: new Map<string, DeltaRecord>(), panel: new Map<string, DeltaRecord>() };
  private readonly pages = new Set<http.ServerResponse>();
  /** Pages that missed a push because they were still receiving an earlier one. */
  private readonly behind = new Set<http.ServerResponse>();
  private readonly log: (message: string) => void;
  private listening?: Promise<string | undefined>;
  private server?: http.Server;
  private timer?: NodeJS.Timeout;
  private nextPush = 0;
  private buildMs = 0;
  private openedAt = -Infinity;
  /** When a chat panel last asked for each swarm. */
  private readonly panels = new Map<string, number>();
  private closed = false;

  /** `chatPanels` says whether the MCP client declares that it can show panels. */
  constructor(private readonly swarms: Swarms, private readonly opts: LiveViewerOptions, private readonly chatPanels = () => false) {
    this.log = opts.log ?? (message => console.error(message));
  }

  /** The coordinator calls this after every change. The first one for an ID is a new or resumed swarm. */
  changed(id: string): void {
    if (this.closed || this.opts.mode === "off") return;
    const started = !this.versions.has(id);
    this.versions.set(id, ++this.revision);
    if (started) this.show(id).catch(() => { /* A viewer problem must not reach the swarm. */ });
    this.schedule();
  }

  /** Undefined if the page can't be served, or if no swarm has started and `start` is not set. */
  async url(start = false): Promise<string | undefined> {
    if (start && !this.closed) this.listening ??= this.listen();
    return this.listening;
  }

  /** The chat panel's view of a swarm, or only its version if that is still `since`. "d12" asks for the changes after version 12. */
  async panel(id: string, asked: string | number): Promise<object> {
    const delta = String(asked).startsWith("d"), since = Number(delta ? String(asked).slice(1) : asked);
    const version = this.versions.get(id);
    if (version === undefined || !this.swarms.listSwarms().includes(id)) throw new Error("This swarm is not in this session.");
    this.panels.set(id, performance.now());
    if (version === since) return { version };
    const viewer_url = await this.listening;
    const record = this.latest("panel", id);
    if (!record) throw new Error("This swarm is not in this session.");
    return { version: record.current, viewer_url, ...(delta && since >= 0 && since <= record.current
      ? { patch: JSON.parse(record.since(since)) } : { run: JSON.parse(record.full()) }) };
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    for (const page of this.pages) page.end();
    this.pages.clear();
    this.server?.close();
    this.server?.closeAllConnections();
    this.sent.page.clear();
    this.sent.panel.clear();
  }

  private async show(id: string): Promise<void> {
    const url = await (this.listening ??= this.listen());
    this.prune();
    if (!url || this.closed || this.opts.mode !== "open") return;
    // A client can declare panels and still not show one, for example until a long call returns.
    if (this.chatPanels()) {
      await new Promise(resolve => setTimeout(resolve, this.opts.panelWaitMs ?? 6000).unref());
      if (this.closed || performance.now() - (this.panels.get(id) ?? -Infinity) < PANEL_ACTIVE_MS) return;
    }
    if (this.pages.size || performance.now() - this.openedAt < OPENING_MS) return;
    this.openedAt = performance.now();
    try { (this.opts.open ?? (target => openInBrowser(target, this.log)))(url); }
    catch (e) { this.log(`The swarm viewer could not open a browser: ${redactSecrets((e as Error).message)}`); }
  }

  private async listen(): Promise<string | undefined> {
    try {
      // Browsers hash scripts with normalized line endings, and a Windows checkout has CRLF.
      const html = (await fs.promises.readFile(PAGE, "utf8")).replace(/\r\n?/g, "\n");
      // Tells the page to connect here instead of starting a demo.
      const page = html.replace("<body>", "<body data-live>");
      const start = page.indexOf("<script>") + "<script>".length;
      const script = page.slice(start, page.lastIndexOf("</script>"));
      if (page === html || !page.includes("<script>") || !script) throw new Error("unexpected page");
      const policy = [
        "default-src 'none'", "connect-src 'self'", "img-src data:", "style-src 'unsafe-inline'",
        `script-src 'sha256-${crypto.createHash("sha256").update(script).digest("base64")}'`,
        "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
      ].join("; ");
      const server = http.createServer((req, res) => {
        try { this.answer(req, res, page, policy); }
        catch { if (!res.headersSent) res.writeHead(500); res.end(); }
      });
      // An open page must not keep the MCP server alive after its client leaves.
      server.on("connection", socket => socket.unref());
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      server.on("error", () => {});
      server.unref();
      this.server = server;
      if (this.closed) { server.close(); return undefined; }
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/${this.token}/`;
      this.log("The swarm viewer is running. Tool results include its link as viewer_url.");
      return url;
    } catch (e) {
      this.log(`The swarm viewer is unavailable (${(e as NodeJS.ErrnoException).code ?? (e as Error).message}).`);
      return undefined;
    }
  }

  private answer(req: http.IncomingMessage, res: http.ServerResponse, page: string, policy: string): void {
    const headers = {
      "Cache-Control": "no-store",
      "Content-Security-Policy": policy,
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    };
    const send = (status: number, type: string, body: string) =>
      res.writeHead(status, { ...headers, "Content-Type": `${type}; charset=utf-8` }).end(body);
    // A foreign Host means another site's name was pointed at this address.
    const port = (this.server!.address() as AddressInfo).port;
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const [, token = "", route, ...rest] = url.pathname.split("/");
    if (req.headers.host !== `127.0.0.1:${port}` || !this.allowed(token) || route === undefined || rest.length) {
      return void send(404, "text/plain", "Not found");
    }
    if (req.method !== "GET") return void send(405, "text/plain", "Read only");
    if (route === "") return void send(200, "text/html", page);
    if (route === "events") {
      res.writeHead(200, { ...headers, "Content-Type": "text/event-stream; charset=utf-8" });
      res.write(this.listing());
      this.pages.add(res);
      res.on("close", () => { this.pages.delete(res); this.behind.delete(res); });
      return;
    }
    if (route === "run") {
      const body = this.record(url.searchParams.get("id") ?? "", url.searchParams.get("since"));
      return void (body === undefined ? send(404, "text/plain", "Not found") : send(200, "application/json", body));
    }
    send(404, "text/plain", "Not found");
  }

  private allowed(token: string): boolean {
    const given = Buffer.from(token), expected = Buffer.from(this.token);
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
  }

  /** The whole record, or only what changed after the version that the page has. */
  private record(id: string, asked: string | null): string | undefined {
    const record = this.latest("page", id);
    if (!record) return undefined;
    const since = asked === null ? NaN : Number(asked), version = record.current;
    return since >= 0 && since <= version
      ? `{"version":${version},"patch":${record.since(since)}}` : `{"version":${version},"run":${record.full()}}`;
  }

  private latest(kind: "page" | "panel", id: string): DeltaRecord | undefined {
    const version = this.versions.get(id);
    if (version === undefined || !this.swarms.listSwarms().includes(id)) return undefined;
    const kept = this.sent[kind], record = kept.get(id) ?? new DeltaRecord();
    if (record.current !== version) {
      const start = performance.now();
      record.update(version, (kind === "page" ? viewerRecord : panelRecord)(this.swarms.getSwarm(id), this.swarms.activities?.(id)));
      if (kind === "page") this.buildMs = performance.now() - start;
    }
    kept.delete(id);
    kept.set(id, record);
    if (kept.size > MAX_RECORDS) kept.delete(kept.keys().next().value!);
    return record;
  }

  /** Forgets swarms that the coordinator has dropped. */
  private prune(): void {
    const known = new Set(this.swarms.listSwarms());
    for (const id of this.versions.keys()) if (!known.has(id)) { this.versions.delete(id); this.sent.page.delete(id); this.sent.panel.delete(id); this.panels.delete(id); }
  }

  /** Newest last, as a server-sent event. */
  private listing(): string {
    this.prune();
    const items = [...this.versions].map(([id, version]) => {
      const { request, phase } = this.swarms.getSwarm(id);
      return { id, version, phase, title: redactSecrets(request).slice(0, TITLE_CHARS) };
    });
    return `data: ${JSON.stringify(items)}\n\n`;
  }

  /** At most four pushes a second, and fewer when records are slow to build. */
  private schedule(): void {
    if (this.timer || !this.pages.size) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.nextPush = performance.now() + Math.max(MIN_PUSH_MS, this.buildMs * 20);
      try {
        const listing = this.listing();
        for (const page of this.pages) {
          if (!page.writableNeedDrain) page.write(listing);
          else if (!this.behind.has(page)) {
            this.behind.add(page);
            page.once("drain", () => { this.behind.delete(page); this.schedule(); });
          }
        }
      } catch { /* The next change tries again. */ }
    }, Math.max(0, this.nextPush - performance.now())).unref();
  }
}
