import { spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { redactSecrets, trackSecretEnvVar } from "../security.js";
import { baseEnv, killTree } from "../tools/command.js";
import { findEngine } from "../tools/container.js";
import type {
  CallContext, Capabilities, ErrorCode, ModelEntry, NormalizedError, NormalizedRequest, NormalizedResponse,
  ProviderAdapter, ToolCall, Usage, ValidationResult,
} from "../types.js";
import { SwarmAdapterError } from "../types.js";
import { estimateOutputTokens, estimateRequestTokens, mapHttpError, mergeCapabilities, stripCodeFencesAndExtractJson, tokenCount } from "./base.js";
import { Semaphore } from "./semaphore.js";

/** Operator settings. Tool callers can't change them. */
export interface LocalAgentConfig {
  /** Lets agents search the web with the program's own search tool. Off by default. */
  web_search?: boolean;
  /** Programs running at once. */
  max_processes?: number;
  /** Full paths, for programs that aren't on PATH. */
  paths?: Partial<Record<LocalAgentId, string>>;
}

export type LocalAgentId = "claude_code";

/** One takes about 330 MB of memory. */
const DEFAULT_PROCESSES = 6;
const THINKING_LEVELS = ["minimal", "low", "medium", "high", "xhigh"];
const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;

export function localAgentConfig(input: unknown = {}): LocalAgentConfig {
  const fail = (message: string): never => { throw new Error(`local_agents${message}`); };
  if (!input || typeof input !== "object" || Array.isArray(input)) fail(" must be an object.");
  const c = input as LocalAgentConfig;
  for (const key of Object.keys(c)) if (!["web_search", "max_processes", "paths"].includes(key)) fail(` has an unknown setting "${key}".`);
  if (c.web_search !== undefined && typeof c.web_search !== "boolean") fail(".web_search must be true or false.");
  if (c.max_processes !== undefined && !(Number.isInteger(c.max_processes) && c.max_processes >= 1 && c.max_processes <= 64)) fail(".max_processes must be a whole number from 1 to 64.");
  if (c.paths !== undefined && (!c.paths || typeof c.paths !== "object" || Array.isArray(c.paths))) fail(".paths must be an object.");
  for (const [id, file] of Object.entries(c.paths ?? {})) {
    if (id !== "claude_code") fail(`.paths has an unknown provider "${id}".`);
    if (typeof file !== "string" || !path.isAbsolute(file)) fail(`.paths.${id} must be a full path.`);
  }
  return c;
}

/** What a program needs to find its own sign-in and the network. API keys are left out, so a run can't be billed to one. */
const SIGN_IN_ENV = ["CLAUDE_CONFIG_DIR", "CLAUDE_CODE_OAUTH_TOKEN", "XDG_CONFIG_HOME", "USER", "LOGNAME",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE"];

export interface AgentReply {
  text: string;
  usage?: Usage;
  model?: string;
  stop?: "end" | "max_tokens";
  /** The program reported a failure. */
  error?: string;
  refused?: boolean;
}

interface Program {
  id: LocalAgentId;
  command: string;
  name: string;
  signIn: string;
  context_window: number;
  args(o: { systemFile: string; model?: string; effort?: string; webSearch: boolean }): string[];
  stdin(blocks: string[]): string;
  parse(stdout: string): AgentReply;
}

const jsonLines = (stdout: string): Record<string, any>[] => stdout.split("\n").flatMap(line => {
  try { const value = JSON.parse(line); return value && typeof value === "object" ? [value] : []; } catch { return []; }
});
const last = (events: Record<string, any>[], test: (e: Record<string, any>) => boolean) => events.filter(test).at(-1);
const count = (value: unknown) => tokenCount(value) ?? 0;

export const CLAUDE_CODE: Program = {
  id: "claude_code", command: "claude", name: "Claude Code", signIn: "Run `claude` in a terminal and sign in.", context_window: 200_000,
  args: ({ systemFile, model, effort, webSearch }) => ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
    "--system-prompt-file", systemFile, "--tools", webSearch ? "WebSearch" : "", ...(webSearch ? ["--allowedTools", "WebSearch"] : []),
    "--permission-prompts", "none", "--safe-mode", "--setting-sources", "", "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence",
    ...(model ? ["--model", model] : []), ...(effort ? ["--effort", effort] : [])],
  // One block per turn. The cache matches whole blocks, so a longer conversation reuses the earlier ones.
  stdin: blocks => JSON.stringify({ type: "user", message: { role: "user", content: blocks.map(text => ({ type: "text", text })) } }) + "\n",
  parse(stdout) {
    const events = jsonLines(stdout), result = last(events, e => e.type === "result");
    if (!result) return { text: "", error: "Claude Code ended without a result." };
    const u = result.usage, cached = count(u?.cache_read_input_tokens);
    return {
      text: typeof result.result === "string" ? result.result : "",
      model: events.find(e => e.type === "system" && e.subtype === "init")?.model,
      stop: result.stop_reason === "max_tokens" ? "max_tokens" : "end",
      // Cache writes are part of the input. A subscription has no surcharge for them.
      ...(u ? { usage: { input_tokens: count(u.input_tokens) + count(u.cache_creation_input_tokens) + cached, output_tokens: count(u.output_tokens), ...(cached ? { cached_input_tokens: cached } : {}) } } : {}),
      ...(result.stop_reason === "refusal" ? { refused: true } : {}),
      ...(result.is_error || result.subtype !== "success" ? { error: String(result.result || result.errors?.join("; ") || result.subtype) } : {}),
    };
  },
};

const processKey = randomBytes(16);

/** The conversation as text. Only the end changes from one turn to the next, so the provider can reuse its cache. */
export function renderRequest(req: NormalizedRequest): { system: string; blocks: string[]; offered: boolean } {
  const forced = typeof req.tool_choice === "object" ? req.tool_choice.name : undefined;
  const tools = req.tool_choice === "none" ? [] : req.tools ?? [];
  const only = forced && tools.length === 1 ? tools[0] : undefined;
  let system = req.system;
  if (only) {
    system += `\n\n# Reply format\nReply with only one JSON object that matches this JSON Schema. No other text.\n${JSON.stringify(only.input_schema)}`;
  } else if (tools.length) {
    system += "\n\n# Tools\nYou call tools by replying with only this JSON, without a code fence or other text:\n" +
      '{"tool_calls":[{"name":"<tool>","input":{...}}]}\n' +
      "Put independent calls in one reply. The results arrive in the next message. These are your only tools for the workspace, and no other call format works.\n" +
      tools.map(t => JSON.stringify({ name: t.name, description: t.description, input_schema: t.input_schema })).join("\n");
  }
  if (req.response_format?.type === "json" && req.response_format.schema) {
    system += `\n\nYour final reply must be only JSON that matches this JSON Schema:\n${JSON.stringify(req.response_format.schema)}`;
  }
  const text = (content: NormalizedRequest["messages"][number]["content"]) => content.flatMap(c => c.type === "text" ? [c.text] : []).join("\n");
  // Files can hold text that looks like the end of a result, so the tag can't be guessed. It stays the same for a conversation.
  const tag = "result_" + createHmac("sha256", processKey).update(req.system + "\0" + (req.messages[0] ? text(req.messages[0].content) : "")).digest("hex").slice(0, 10);
  const blocks: string[] = [];
  const names = new Map<string, string>();
  for (const m of req.messages) {
    let part: string;
    if (m.role === "assistant") {
      const calls = m.content.flatMap(c => c.type === "tool_use" ? [c] : []);
      for (const c of calls) names.set(c.id, c.name);
      part = "Your earlier reply:\n" + [text(m.content), calls.length ? JSON.stringify({ tool_calls: calls.map(c => ({ name: c.name, input: c.input })) }) : ""].filter(Boolean).join("\n");
    } else if (m.role === "tool") {
      part = `<${tag} tool="${names.get(m.tool_call_id) ?? "tool"}">\n${text(m.content)}\n</${tag}>`;
    } else part = text(m.content);
    if (m.role === "assistant" || !blocks.length) blocks.push(part);
    else blocks[blocks.length - 1] += "\n\n" + part;
  }
  if (forced && !only) blocks.push(`Reply now with a single call to ${forced}. Other calls won't run.`);
  // A forced report is plain JSON, so its fields are never read as calls.
  return { system, blocks, offered: tools.length > 0 && !only };
}

const CALLS = /\{\s*"tool_calls"\s*:/;

/** Where the JSON object that begins at `start` ends, or -1 if it never does. */
function objectEnd(s: string, start: number): number {
  let depth = 0, quoted = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (quoted) { if (c === "\\") i++; else if (c === '"') quoted = false; }
    else if (c === '"') quoted = true;
    else if (c === "{") depth++;
    else if (c === "}" && !--depth) return i + 1;
  }
  return -1;
}

/** Undefined when the reply tries to call tools but can't be read. */
export function parseReply(raw: string, offered: boolean, newId: () => string): { text: string; json?: unknown; calls: ToolCall[] } | undefined {
  const read = (s: string) => { try { return JSON.parse(s) as unknown; } catch { return undefined; } };
  const listIn = (value: unknown) => value && typeof value === "object" ? (value as { tool_calls?: unknown }).tool_calls : undefined;
  const whole = read(raw.trim());
  let start = offered && whole === undefined ? raw.search(CALLS) : -1;
  const answer = () => { const json = whole ?? read(stripCodeFencesAndExtractJson(raw)); return { text: raw, ...(json !== undefined ? { json } : {}), calls: [] }; };
  let list = offered ? listIn(whole) : undefined;
  if (list === undefined) {
    if (start < 0) return answer();
    let end: number;
    for (;;) {
      end = objectEnd(raw, start);
      list = end < 0 ? undefined : listIn(read(raw.slice(start, end)));
      if (list !== undefined) break;
      // An answer may mention the format in a sentence. A broken call starts its line, stops short or ends the reply.
      const inSentence = end >= 0 && raw.slice(end).trim() && raw.slice(raw.lastIndexOf("\n", start) + 1, start).trim();
      if (!inSentence) return undefined;
      // A real call can still follow the sentence.
      const next = raw.slice(end).search(CALLS);
      if (next < 0) return answer();
      start = end + next;
    }
    // Some replies put each call in its own object. Anything after other text may rest on invented results.
    for (let from = end; Array.isArray(list);) {
      const next = raw.slice(from).match(/^\s*(?=\{\s*"tool_calls"\s*:)/);
      if (!next) break;
      const at = from + next[0].length, stop = objectEnd(raw, at), more = stop < 0 ? undefined : listIn(read(raw.slice(at, stop)));
      if (!Array.isArray(more)) return undefined;
      list = [...list, ...more];
      from = stop;
    }
  }
  if (!Array.isArray(list) || !list.length) return undefined;
  const calls: ToolCall[] = [];
  for (const c of list as { name?: unknown; input?: unknown }[]) {
    if (!c || typeof c.name !== "string" || !c.name.trim() || (c.input !== undefined && (!c.input || typeof c.input !== "object" || Array.isArray(c.input)))) return undefined;
    calls.push({ id: newId(), name: c.name, input: (c.input ?? {}) as Record<string, unknown> });
  }
  return { text: start > 0 ? raw.slice(0, start).replace(/```(?:json)?\s*$/, "").trim() : "", calls };
}

function failure(program: Program, message: string): SwarmAdapterError {
  const text = redactSecrets(message).slice(0, 400);
  const is = (code: ErrorCode, retryable: boolean, prefix = "") => new SwarmAdapterError({ code, message: prefix + text, retryable });
  if (/not logged in|\/login|log ?in again|sign in|unauthori[sz]ed|authenticat|\b401\b/i.test(text)) return is("auth_error", false, `${program.name} isn't signed in. ${program.signIn} It said: `);
  if (/limit reached|usage limit|hit your .*limit|rate.?limit|too many requests|quota|overloaded|\b(429|529)\b/i.test(text)) return is("rate_limit", true);
  if (/prompt is too long|context (length|window)|maximum context/i.test(text)) return is("context_exceeded", false);
  if (/selected model|model.*(not found|not supported|does not exist|not exist|no access)|unknown model/i.test(text)) return is("model_not_found", false);
  return is("server_error", true);
}

/**
 * Uses an agent program the user has installed and signed in to as a plain model.
 * It gets no tools of its own, except web search if the operator allows it, so
 * workspaces, evidence and reviews work the same as with any other provider.
 */
export class LocalAgentAdapter implements ProviderAdapter {
  readonly id: LocalAgentId;
  private readonly slots: Semaphore;
  private calls = 0;

  constructor(private readonly program: Program, private readonly config: LocalAgentConfig = {}, private readonly agentFolders: string[] = []) {
    this.id = program.id;
    this.slots = new Semaphore(config.max_processes ?? DEFAULT_PROCESSES);
    trackSecretEnvVar("CLAUDE_CODE_OAUTH_TOKEN");
  }

  private find(): string | undefined {
    const set = this.config.paths?.[this.id];
    if (!set) return findEngine(this.program.command, this.agentFolders);
    // Windows can't start scripts such as npm's claude.cmd without a shell.
    if (process.platform === "win32" && /\.(cmd|bat|ps1)$/i.test(set)) return undefined;
    try { fs.accessSync(set, fs.constants.X_OK); return fs.statSync(set).isFile() ? set : undefined; } catch { return undefined; }
  }

  private problem(entry: ModelEntry, level: unknown = entry.params?.thinking_level): { code: ErrorCode; message: string } | undefined {
    const { name, command } = this.program;
    const invalid = (message: string) => ({ code: "invalid_request" as const, message });
    if (entry.api_key_env || entry.base_url) return invalid(`${name} uses its own sign-in, so api_key_env and base_url don't apply.`);
    if (!entry.model) return invalid(`Set model to one ${name} knows, or to "default".`);
    // It becomes a command argument, so it must not look like an option.
    if (!/^[a-z0-9][\w.:/@[\]-]{0,127}$/i.test(entry.model)) return invalid("Invalid model name.");
    if (level !== undefined && !THINKING_LEVELS.includes(level as string)) return invalid(`thinking_level must be one of ${THINKING_LEVELS.join(", ")}.`);
    if (!this.find()) {
      const set = this.config.paths?.[this.id];
      if (set) return { code: "capability_missing", message: `local_agents.paths.${this.id} in the server config must be a program file that exists and can be run${process.platform === "win32" ? ", not a .cmd, .bat or .ps1 script" : ""}: ${set}` };
      return { code: "capability_missing", message: `${name} was not found on PATH. Install it${process.platform === "win32" ? ` so that ${command}.exe is on PATH (npm's ${command}.cmd can't be started directly)` : ""}, or set local_agents.paths.${this.id} in the server config.` };
    }
    return undefined;
  }

  async validate(entry: ModelEntry): Promise<ValidationResult> {
    const problem = this.problem(entry);
    return problem ? { ok: false, error: problem.message } : { ok: true };
  }

  capabilities(entry: ModelEntry): Capabilities {
    return mergeCapabilities({
      context_window: this.program.context_window, max_output_tokens: 32_000, tool_calling: true, parallel_tool_calls: true, structured_output: "none",
      vision: false, streaming: false, system_prompt: "native", supports_stop_sequences: false, token_counting: "local_estimate",
    }, entry);
  }

  async complete(req: NormalizedRequest, entry: ModelEntry, ctx: CallContext): Promise<NormalizedResponse> {
    const level = req.params?.thinking_level ?? entry.params?.thinking_level;
    const problem = this.problem(entry, level);
    if (problem) throw new SwarmAdapterError({ ...problem, retryable: false });
    const started = Date.now();
    const { system, blocks, offered } = renderRequest(req);
    const newId = () => `${this.id}_${++this.calls}`;
    const usage: Usage = { input_tokens: 0, output_tokens: 0 };
    // A failed call can still have used tokens. They belong in the budget.
    const fail = (error: unknown) => {
      if (error instanceof SwarmAdapterError && usage.input_tokens + usage.output_tokens > 0) error.usage = usage;
      return error;
    };
    let reply!: AgentReply, parsed: ReturnType<typeof parseReply>;
    for (let attempt = 0; attempt < 2 && !parsed; attempt++) {
      let error: SwarmAdapterError | undefined;
      try { ({ reply, error } = await this.run(system, blocks, level, entry, ctx)); } catch (e) { throw fail(e); }
      if (error && !reply.usage) throw fail(error);
      const used = reply.usage ?? { input_tokens: estimateRequestTokens({ system, messages: blocks.map(text => ({ role: "user", content: [{ type: "text", text }] })) }), output_tokens: estimateOutputTokens(reply.text), estimated: true };
      usage.input_tokens += used.input_tokens;
      usage.output_tokens += used.output_tokens;
      if (used.cached_input_tokens) usage.cached_input_tokens = (usage.cached_input_tokens ?? 0) + used.cached_input_tokens;
      if (used.estimated) usage.estimated = true;
      if (error) throw fail(error);
      parsed = parseReply(reply.text, offered, newId);
      // Ask again here. The pipeline would take it for a final report and end the task.
      if (!parsed) blocks.push(`Your earlier reply:\n${reply.text}`, "Those tool calls could not be read, so none ran. Send them again as valid JSON in the format above. If that was your final answer, send it again without the tool_calls JSON.");
    }
    if (!parsed) throw fail(new SwarmAdapterError({ code: "output_malformed", message: `${this.program.name} sent tool calls that could not be read.`, retryable: false }));
    return {
      text: parsed.text, ...(parsed.json !== undefined ? { json: parsed.json } : {}), tool_calls: parsed.calls,
      stop_reason: parsed.calls.length ? "tool_use" : reply.stop ?? "end",
      usage, model_used: reply.model ?? entry.model!, alias: entry.alias ?? this.id, provider: this.id, latency_ms: Date.now() - started,
    };
  }

  private async run(system: string, blocks: string[], level: string | undefined, entry: ModelEntry, ctx: CallContext): Promise<{ reply: AgentReply; error?: SwarmAdapterError }> {
    ctx.onActivity?.("waiting");
    await this.slots.acquire(ctx.abort);
    ctx.onActivity?.("thinking");
    let dir: string | undefined;
    try {
      // An empty folder, so the program finds no project files or instructions to add.
      dir = fs.mkdtempSync(path.join(tmpdir(), "building-blocks-agent-"));
      const systemFile = path.join(dir, "system.txt"), cwd = path.join(dir, "empty");
      fs.mkdirSync(cwd);
      fs.writeFileSync(systemFile, system, { mode: 0o600 });
      const args = this.program.args({
        systemFile, webSearch: this.config.web_search ?? false,
        ...(entry.model !== "default" ? { model: entry.model } : {}), ...(level ? { effort: level === "minimal" ? "low" : level } : {}),
      });
      const { stdout, stderr, code } = await this.spawn(this.find()!, args, this.program.stdin(blocks), cwd, ctx);
      const reply = this.program.parse(stdout);
      if (reply.refused) return { reply, error: new SwarmAdapterError({ code: "content_filtered", message: "The model declined this request.", retryable: false }) };
      if (reply.error || code !== 0) return { reply, error: failure(this.program, [reply.error, reply.error && stdout.trim() ? "" : stderr.trim().slice(-300)].filter(Boolean).join(" ") || `${this.program.name} exited with code ${code}.`) };
      return { reply };
    } finally {
      this.slots.release();
      // Windows can hold the folder for a moment after the program ends.
      if (dir) fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }, () => undefined);
    }
  }

  private spawn(file: string, args: string[], input: string, cwd: string, ctx: CallContext): Promise<{ stdout: string; stderr: string; code: number | null }> {
    const timeout = Number.isFinite(ctx.timeout_ms) && ctx.timeout_ms > 0 ? ctx.timeout_ms : 120_000;
    return new Promise((resolve, reject) => {
      if (ctx.abort.aborted) return reject(new SwarmAdapterError({ code: "timeout", message: "Request aborted by caller", retryable: false }));
      const notStarted = (e: NodeJS.ErrnoException) => new SwarmAdapterError({ code: "capability_missing", message: `${this.program.name} could not start: ${e.code ?? "unknown error"}`, retryable: false });
      const env = { ...baseEnv(SIGN_IN_ENV), DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" };
      const start = () => spawn(file, args, { cwd, env, shell: false, windowsHide: true, detached: process.platform !== "win32", stdio: ["pipe", "pipe", "pipe"] });
      let child: ReturnType<typeof start>;
      // Some failures are thrown, others arrive as an event.
      try { child = start(); } catch (e) { return reject(notStarted(e as NodeJS.ErrnoException)); }
      const out: Buffer[] = [], err: Buffer[] = [];
      let bytes = 0, settled = false;
      const settle = (finish: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        ctx.abort.removeEventListener("abort", onAbort);
        finish();
      };
      const stop = (error: SwarmAdapterError) => settle(() => { void killTree(child).finally(() => reject(error)); });
      const onAbort = () => stop(new SwarmAdapterError({ code: "timeout", message: "Request aborted by caller", retryable: false }));
      const timer = setTimeout(() => stop(new SwarmAdapterError({ code: "timeout", message: `${this.program.name} timed out after ${timeout}ms`, retryable: true })), timeout);
      ctx.abort.addEventListener("abort", onAbort, { once: true });
      const collect = (into: Buffer[]) => (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > MAX_OUTPUT_BYTES) stop(new SwarmAdapterError({ code: "server_error", message: `${this.program.name} sent too much output.`, retryable: false }));
        else into.push(chunk);
      };
      child.stdout.on("data", collect(out));
      child.stderr.on("data", collect(err));
      // It can exit before it has read everything. Its own error says why.
      child.stdin.on("error", () => undefined);
      child.once("error", (e: NodeJS.ErrnoException) => settle(() => reject(notStarted(e))));
      child.once("close", code => settle(() => resolve({ stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8"), code })));
      child.stdin.end(input);
    });
  }

  mapError(err: unknown): NormalizedError {
    return mapHttpError(err);
  }
}
