import { approvers } from "../swarm/approvals.js";
import { fork } from "node:child_process";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdirSync, lstatSync } from "node:fs";
import { resolve } from "node:path";
import { once } from "node:events";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { InitializeRequestSchema, type JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import type { Outbound } from "./worker.js";
import { toolSet } from "../tool-list.js";

export interface GatewayOptions {
  tokens: Record<string, string>;
  root: string;
  port?: number;
  maxSessions?: number;
  perTenant?: number;
  idleMs?: number;
}

const digest = (value: string) => createHash("sha256").update(value).digest();
const MAX_BODY = 1024 * 1024;
const HOST = "127.0.0.1";

function credentials(tokens: GatewayOptions["tokens"]) {
  if (!tokens || typeof tokens !== "object" || Array.isArray(tokens))
    throw new Error("Expected a tenant-to-token map");
  const entries = Object.entries(tokens);
  const seen = new Set<string>();
  const keys = entries.map(([tenant, key]) => {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(tenant) || typeof key !== "string" ||
        !/^[A-Za-z0-9._~+/-]{32,256}={0,2}$/.test(key) || seen.has(key))
      throw new Error("Expected distinct bearer tokens (minimum 32 characters) and safe tenant IDs");
    seen.add(key);
    return { id: digest(tenant).toString("hex"), hash: digest(key) };
  });
  if (!keys.length) throw new Error("No HTTP tenants configured");
  return (req: IncomingMessage) => {
    const match = /^Bearer ([^\s]+)$/i.exec(req.headers.authorization ?? "");
    if (!match || req.headersDistinct.authorization?.length !== 1) return;
    const presented = digest(match[1]);
    return keys.find(({ hash }) => timingSafeEqual(hash, presented))?.id;
  };
}

function refuse(res: ServerResponse, status: number) {
  if (res.headersSent) return res.destroy();
  if (status === 401) res.setHeader("www-authenticate", 'Bearer realm="building-blocks"');
  res.writeHead(status, { Connection: "close", "Cache-Control": "no-store" });
  res.end();
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  if (Number(req.headers["content-length"]) > MAX_BODY) throw new RangeError();
  let length = 0;
  const parts: Buffer[] = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > MAX_BODY) throw new RangeError();
    parts.push(chunk);
  }
  return JSON.parse(Buffer.concat(parts).toString("utf8"));
}

interface Session {
  tenant: string;
  transport: StreamableHTTPServerTransport;
  touched: number;
  pending: number;
  close(): void;
}

export async function startGateway(options: GatewayOptions) {
  const authenticate = credentials(options.tokens);
  const { port = 8787, maxSessions = 16, perTenant = 4, idleMs = 900_000 } = options;
  for (const n of [maxSessions, perTenant, idleMs]) {
    if (!Number.isSafeInteger(n) || n < 1) throw new Error("Invalid HTTP limit");
  }
  const sessions = new Map<string, Session>();
  const exiting = new Set<Promise<void>>();
  let closing = false;
  function spawnSession(tenant: string) {
    const id = randomUUID();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => id });
    const root = resolve(options.root, tenant);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    if (lstatSync(root).isSymbolicLink()) throw new Error("Invalid checkpoint directory");
    const source = import.meta.url.endsWith(".ts");
    const child = fork(new URL(source ? "./worker.ts" : "./worker.js", import.meta.url), [], {
      execArgv: [...(source ? ["--import", "tsx"] : []), "--max-old-space-size=256"],
      env: workerEnv(root),
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      windowsHide: true,
    });
    const ended = new Promise<void>(resolve => {
      // A disconnected IPC handle on Windows may never emit close after exit.
      child.once("exit", () => resolve());
      child.once("error", () => { if (!child.pid) resolve(); });
    });
    exiting.add(ended);
    const session: Session = {
      tenant, transport, touched: Date.now(), pending: 0,
      close() {
        if (!sessions.delete(id)) return;
        void transport.close().catch(() => {});
        if (child.connected) child.disconnect();
        const timer = setTimeout(() => child.kill("SIGKILL"), 1500);
        timer.unref();
        void ended.then(() => clearTimeout(timer));
      },
    };
    sessions.set(id, session);
    void ended.then(() => { exiting.delete(ended); session.close(); });
    child.on("error", session.close);
    transport.onclose = session.close;
    child.on("message", ({ message, relatedRequestId }: Outbound) => {
      if (!sessions.has(id)) return;
      void transport.send(message, { relatedRequestId }).catch(session.close);
    });
    transport.onmessage = (message: JSONRPCMessage) => {
      // Keep the HTTP authorization header and transport metadata in the parent.
      if (!child.connected) return session.close();
      child.send(message, (err: Error | null) => { if (err) session.close(); });
    };
    return session;
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    if (closing) return refuse(res, 503);
    if (req.url !== "/mcp") return refuse(res, 404);
    const authority = HOST + ":" + req.socket.localPort;
    if (req.headers.host !== authority || req.headersDistinct.host?.length !== 1 ||
        (req.headers.origin !== undefined && req.headers.origin !== "http://" + authority))
      return refuse(res, 403);
    const tenant = authenticate(req);
    if (!tenant) return refuse(res, 401);
    if (!["POST", "GET", "DELETE"].includes(req.method ?? "")) return refuse(res, 405);
    const header = req.headers["mcp-session-id"];
    let session = typeof header === "string" ? sessions.get(header) : undefined;
    if (header !== undefined && session?.tenant !== tenant) return refuse(res, 404);
    let body: unknown;
    if (req.method === "POST") {
      if (req.headers["content-encoding"] ||
          req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json")
        return refuse(res, 415);
      try { body = await readBody(req); }
      catch (e) { return refuse(res, e instanceof RangeError ? 413 : 400); }
      if (closing || res.destroyed) return refuse(res, 503);
      if (session && sessions.get(header as string) !== session) return refuse(res, 404);
      if (Array.isArray(body) || !body || typeof body !== "object") return refuse(res, 400);
    }
    const initializing = !session;
    if (!session) {
      if (!InitializeRequestSchema.safeParse(body).success || !("id" in (body as object)))
        return refuse(res, 400);
      if (exiting.size >= maxSessions ||
          [...sessions.values()].filter(s => s.tenant === tenant).length >= perTenant) return refuse(res, 429);
      session = spawnSession(tenant);
      await session.transport.start();
    }
    const current = session;
    if (current.pending >= 64 && req.method !== "DELETE") return refuse(res, 429);
    current.pending++;
    current.touched = Date.now();
    res.setHeader("Cache-Control", "no-store");
    res.once("close", () => {
      current.pending--;
      if (initializing && (!current.transport.sessionId || res.statusCode >= 400 || !res.writableFinished))
        current.close();
    });
    await current.transport.handleRequest(req, res, body);
  }

  const server = createServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, (req, res) => {
    void handle(req, res).catch(() => refuse(res, 500));
  });
  server.maxConnections = 256;
  server.listen(port, HOST);
  await once(server, "listening");
  const sweep = setInterval(() => {
    for (const session of sessions.values()) {
      if (Date.now() - session.touched >= idleMs) session.close();
    }
  }, Math.min(30_000, idleMs));
  sweep.unref();
  return {
    url: new URL("http://" + HOST + ":" + (server.address() as { port: number }).port + "/mcp"),
    get activeSessions() { return sessions.size; },
    get workerCount() { return exiting.size; },
    async close() {
      closing = true;
      clearInterval(sweep);
      const stopped = new Promise<void>(resolve => server.close(() => resolve()));
      for (const session of sessions.values()) session.close();
      server.closeAllConnections();
      await Promise.all([stopped, ...exiting]);
    },
  };
}

/** Workers get nothing else from this process. Without the approver keys they would accept unsigned approvals. */
export function workerEnv(root: string): NodeJS.ProcessEnv {
  const keys = process.env.BUILDING_BLOCKS_APPROVERS;
  return { SystemRoot: process.env.SystemRoot, BUILDING_BLOCKS_CHECKPOINT_DIR: root,
    ...(keys === undefined ? {} : { BUILDING_BLOCKS_APPROVERS: keys }),
    ...(toolSet() === "all" ? {} : { BUILDING_BLOCKS_TOOLS: toolSet() }) };
}

export async function runGateway() {
  approvers(); // Fail at startup, not in every session.
  toolSet();
  let tokens: GatewayOptions["tokens"];
  try { tokens = JSON.parse(process.env.BUILDING_BLOCKS_HTTP_TOKENS ?? ""); }
  catch { throw new Error("Set BUILDING_BLOCKS_HTTP_TOKENS to a JSON tenant-to-token map"); }
  const gateway = await startGateway({
    tokens,
    root: resolve(process.env.BUILDING_BLOCKS_CHECKPOINT_DIR || ".building-blocks-checkpoints", "http"),
    port: Number(process.env.BUILDING_BLOCKS_HTTP_PORT ?? 8787),
  });
  console.error("Building Blocks MCP HTTP listening on " + gateway.url.href);
  const shutdown = () => { void gateway.close(); };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
