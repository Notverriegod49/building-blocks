import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { CLAUDE_CODE, LocalAgentAdapter, localAgentConfig, parseReply, renderRequest } from "../src/adapters/local-agent.js";
import { AdapterRegistry, createDefaultAdapterRegistry } from "../src/adapters/index.js";
import { createBuildingBlocksServer } from "../src/server.js";
import { BudgetTracker, CallPipeline } from "../src/routing/pipeline.js";
import { DEFAULT_LIMITS, ModelRouter, normalizeSwarmConfig } from "../src/routing/router.js";
import { redactSecrets } from "../src/security.js";
import type { CallContext, ModelEntry, NormalizedRequest } from "../src/types.js";

const dir = fs.mkdtempSync(path.join(tmpdir(), "bb-local-agent-"));
after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
let n = 0;

/** A stand-in for the installed program: a script that gets the same input, files and environment. */
function fake(body: string, base = CLAUDE_CODE, config = {}) {
  const script = path.join(dir, `fake-${++n}.mjs`);
  fs.writeFileSync(script, `import fs from "node:fs"; const systemFile = process.argv[2], input = fs.readFileSync(0, "utf8");
const reply = (result, extra = {}) => console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", result, usage: { input_tokens: 2, cache_creation_input_tokens: 10, cache_read_input_tokens: 88, output_tokens: 5 }, ...extra }));\n${body}`);
  return new LocalAgentAdapter({ ...base, args: o => [script, o.systemFile, o.model ?? "none", o.effort ?? "none"] }, { ...config, paths: { [base.id]: process.execPath } });
}
const entry = (o: Partial<ModelEntry> = {}): ModelEntry => ({ provider: "claude_code", model: "sonnet", alias: "main", ...o });
const ctx = (o: Partial<CallContext> = {}): CallContext => ({ swarm_id: "s", agent_id: "a", tier: "specialist", timeout_ms: 30_000, abort: new AbortController().signal, trace_id: "t", ...o });
const tools = [{ name: "fs_read", description: "Read a file", input_schema: { type: "object" } }];
const request = (o: Partial<NormalizedRequest> = {}): NormalizedRequest => ({ system: "Be careful.", messages: [{ role: "user", content: [{ type: "text", text: "Do it" }] }], ...o });

test("a call returns text, whole-prompt usage and the cached part", async () => {
  const r = await fake(`reply("Hello")`).complete(request(), entry(), ctx());
  assert.equal(r.text, "Hello");
  assert.deepEqual(r.usage, { input_tokens: 100, output_tokens: 5, cached_input_tokens: 88 });
  assert.deepEqual([r.stop_reason, r.provider, r.alias], ["end", "claude_code", "main"]);
});

test("tool calls come back as normal calls, and results go out in the next turn", async () => {
  const adapter = fake(`const blocks = JSON.parse(input).message.content; reply(blocks.length === 1 ? 'Reading.\\n{"tool_calls":[{"name":"fs_read","input":{"path":"a.js"}}]}' : blocks[1].text)`);
  const req = request({ tools, tool_choice: "auto" });
  const first = await adapter.complete(req, entry(), ctx());
  assert.equal(first.stop_reason, "tool_use");
  assert.equal(first.text, "Reading.");
  assert.deepEqual(first.tool_calls.map(c => [c.name, c.input]), [["fs_read", { path: "a.js" }]]);
  req.messages.push({ role: "assistant", content: first.tool_calls.map(c => ({ type: "tool_use" as const, ...c })) },
    { role: "tool", tool_call_id: first.tool_calls[0].id, content: [{ type: "text", text: "const a = 1;" }] });
  const second = await adapter.complete(req, entry(), ctx());
  // The echoed block holds the earlier call, so read it back as a call again.
  assert.equal(second.tool_calls[0].name, "fs_read");
  assert.match(renderRequest(req).blocks[1], /<(result_\w+) tool="fs_read">\nconst a = 1;\n<\/\1>/);
});

test("each turn only adds to the prompt, so the cache can match it", () => {
  const req = request({ tools, tool_choice: "auto" });
  const before = renderRequest(req);
  req.messages.push({ role: "assistant", content: [{ type: "tool_use", id: "1", name: "fs_read", input: {} }] }, { role: "tool", tool_call_id: "1", content: [{ type: "text", text: "x" }] },
    { role: "user", content: [{ type: "text", text: "A teammate says hi" }] });
  const after = renderRequest(req);
  assert.equal(after.system, before.system);
  assert.deepEqual(after.blocks.slice(0, before.blocks.length), before.blocks);
  assert.equal(after.blocks.length, before.blocks.length + 1);
});

test("a forced report states its schema, or names the tool when others were offered", () => {
  const submit = { name: "submit", description: "", input_schema: { type: "object", required: ["ok"] } };
  assert.match(renderRequest(request({ tools: [submit], tool_choice: { name: "submit" } })).system, /only one JSON object.*\n.*"required":\["ok"\]/);
  const both = request({ tools: [...tools, submit], tool_choice: { name: "submit" } });
  assert.equal(renderRequest(both).system, renderRequest({ ...both, tool_choice: "auto" }).system);
  assert.match(renderRequest(both).blocks.at(-1)!, /single call to submit/);
});

test("replies are read with fences, prose and code inside strings", () => {
  const id = () => "x", code = "```js\nconst a = { b: `c` };\n```";
  const call = JSON.stringify({ tool_calls: [{ name: "fs_write", input: { content: code } }] });
  for (const raw of [call, "Sure:\n" + call, "```json\n" + call + "\n```"]) assert.equal(parseReply(raw, true, id)?.calls[0].input.content, code, raw);
  assert.deepEqual(parseReply(JSON.stringify({ summary: code }), true, id)?.json, { summary: code });
  // A report may quote the format.
  assert.deepEqual(parseReply(JSON.stringify({ summary: "Reads {\"tool_calls\":[" }), true, id)?.calls, []);
  assert.deepEqual(parseReply("All done.", true, id), { text: "All done.", calls: [] });
  for (const bad of ['{"tool_calls":[{"name":"a","input":{]}', '{"tool_calls":[]}', '{"tool_calls":[{"name":"a","input":"x"}]}']) assert.equal(parseReply(bad, true, id), undefined, bad);
  // Without tools the same text is only a reply.
  assert.deepEqual(parseReply(call, false, id)?.calls, []);
});

test("only real calls run when a reply holds more than one JSON object", () => {
  const id = () => "x", call = (name: string) => JSON.stringify({ tool_calls: [{ name, input: { a: "}" } }] });
  const names = (raw: string) => parseReply(raw, true, id)?.calls.map(c => c.name);
  assert.deepEqual(names(call("a") + "\nThen I will check {foo}."), ["a"]);
  assert.deepEqual(names(call("a") + "\n" + call("b")), ["a", "b"]);
  // The second call follows a result the model made up.
  assert.deepEqual(names(call("a") + "\nIt returned {}.\n" + call("b")), ["a"]);
  assert.equal(names(call("a") + '\n{"tool_calls":[{"name":'), undefined);
  assert.equal(names(call(" ")), undefined);
  assert.deepEqual(names('I will use {"tool_calls": [...]} to read it:\n' + call("a")), ["a"]);
  assert.equal(parseReply(`{"other":{"tool_calls":[]},${call("a").slice(1)}`, true, id)?.text, "");
  const answer = 'I updated parseReply to handle {"tool_calls": [...]} properly.';
  assert.deepEqual(parseReply(answer, true, id), { text: answer, calls: [] });
  for (const bad of ['Reading.\n{"tool_calls": [...]}\nDone.', 'Reading. {"tool_calls": [...]}', 'Reading. {"tool_calls":[{"name":"a"']) assert.equal(parseReply(bad, true, id), undefined, bad);
});

test("a forced report may have its own tool_calls field", async () => {
  const report = { tool_calls: [], summary: "none" };
  const r = await fake(`reply(${JSON.stringify(JSON.stringify(report))})`).complete(request({ tools: [{ name: "submit", description: "", input_schema: { type: "object" } }], tool_choice: { name: "submit" } }), entry(), ctx());
  assert.deepEqual([r.json, r.tool_calls, r.usage.output_tokens], [report, [], 5]);
});

test("tokens used by a failed call count toward the budget", async () => {
  const run = async (body: string) => {
    const adapters = new AdapterRegistry(), budget = new BudgetTracker();
    adapters.register(fake(body));
    const config = normalizeSwarmConfig({ models: { main: { provider: "claude_code", model: "sonnet" } }, model_bindings: { tiers: { specialist: "main" } } });
    await assert.rejects(new CallPipeline(adapters, new ModelRouter(adapters)).execute({ swarm_id: "s", config, limits: DEFAULT_LIMITS, budget, agent: { agent_id: "a", tier: "specialist" }, request: request({ tools, tool_choice: "auto" }), callbacks: { toolExecutor: async () => ({ content: "" }) as any } }));
    assert.equal(budget.getReserved().tokens, 0);
    return budget.snapshot(config).total_tokens;
  };
  assert.deepEqual(await Promise.all([run(`reply('{"tool_calls":[')`), run(`reply("", { stop_reason: "refusal" })`)]), [210, 105]);
});

test("characters split between chunks survive, and endless output is stopped", async () => {
  const split = fake(`const b = Buffer.from(JSON.stringify({ type: "result", subtype: "success", result: "naïve 🙂" }) + "\\n"), at = b.indexOf(0xf0) + 2;
process.stdout.write(b.subarray(0, at)); await new Promise(r => setTimeout(r, 100)); process.stdout.write(b.subarray(at));`);
  assert.equal((await split.complete(request(), entry(), ctx())).text, "naïve 🙂");
  const endless = fake(`const b = Buffer.alloc(1 << 20, 97); const more = () => process.stdout.write(b, more); more();`);
  await assert.rejects(endless.complete(request(), entry(), ctx()), { code: "server_error", message: /too much output/ });
});

test("a configured program that can't be started is reported once and not retried", async () => {
  const script = path.join(dir, "claude.cmd"), notProgram = path.join(dir, "broken.exe");
  fs.writeFileSync(script, "@echo off\n");
  fs.writeFileSync(notProgram, "not a program", { mode: 0o755 });
  // On Windows a script needs a shell. Elsewhere this one isn't marked as a program.
  for (const file of [path.join(dir, "missing"), dir, script]) {
    const adapter = new LocalAgentAdapter(CLAUDE_CODE, { paths: { claude_code: file } });
    assert.match((await adapter.validate(entry())).error!, /local_agents\.paths\.claude_code/, file);
    await assert.rejects(adapter.complete(request(), entry(), ctx()), { code: "capability_missing", retryable: false }, file);
  }
  if (process.platform === "win32") await assert.rejects(new LocalAgentAdapter(CLAUDE_CODE, { paths: { claude_code: notProgram } }).complete(request(), entry(), ctx()), { code: "capability_missing", retryable: false });
});

test("the sign-in token is hidden wherever text is redacted", () => {
  const saved = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  process.env.CLAUDE_CODE_OAUTH_TOKEN = "made-up-token-value";
  try {
    new LocalAgentAdapter(CLAUDE_CODE);
    assert.doesNotMatch(redactSecrets("It said made-up-token-value"), /made-up/);
  } finally { if (saved === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN; else process.env.CLAUDE_CODE_OAUTH_TOKEN = saved; }
});

test("unreadable tool calls are asked for once more, and both calls are counted", async () => {
  const retry = fake(`reply(input.includes("could not be read") ? '{"tool_calls":[{"name":"fs_read","input":{}}]}' : '{"tool_calls":[{"name":')`);
  const r = await retry.complete(request({ tools, tool_choice: "auto" }), entry(), ctx());
  assert.equal(r.tool_calls.length, 1);
  assert.deepEqual([r.usage.input_tokens, r.usage.output_tokens], [200, 10]);
  await assert.rejects(fake(`reply('{"tool_calls":[')`).complete(request({ tools, tool_choice: "auto" }), entry(), ctx()), { code: "output_malformed" });
});

test("the program gets no API keys, starts in an empty folder and leaves nothing behind", async () => {
  const names = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "MY_SECRET", "CLAUDE_CONFIG_DIR"], saved = names.map(k => process.env[k]);
  for (const k of names) process.env[k] = "fake-" + k;
  try {
    const r = await fake(`reply(JSON.stringify({ keys: Object.keys(process.env).filter(k => ${JSON.stringify(names)}.includes(k)), files: fs.readdirSync("."), cwd: process.cwd(), system: fs.readFileSync(systemFile, "utf8"), args: process.argv.slice(3) }))`)
      .complete(request(), entry({ params: { thinking_level: "minimal" } }), ctx());
    const seen = r.json as Record<string, any>;
    assert.deepEqual(seen.keys, ["CLAUDE_CONFIG_DIR"]);
    assert.deepEqual([seen.files, seen.system, seen.args], [[], "Be careful.", ["sonnet", "low"]]);
    for (let i = 0; i < 40 && fs.existsSync(path.dirname(seen.cwd)); i++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(fs.existsSync(path.dirname(seen.cwd)), false);
  } finally { names.forEach((k, i) => saved[i] === undefined ? delete process.env[k] : process.env[k] = saved[i]); }
});

test("failures are sorted into sign-in, limit, model, refusal and other", async () => {
  const cases = [["Not logged in · Please run /login", "auth_error"], ["Claude usage limit reached", "rate_limit"], ["There's an issue with the selected model (x)", "model_not_found"], ["Boom", "server_error"]];
  await Promise.all(cases.map(([message, code]) => assert.rejects(fake(`reply(${JSON.stringify(message)}, { is_error: true }); process.exitCode = 1`).complete(request(), entry(), ctx()), { code })));
  await assert.rejects(fake(`reply("", { stop_reason: "refusal" })`).complete(request(), entry(), ctx()), { code: "content_filtered" });
  await assert.rejects(fake(`console.error("bad option"); process.exitCode = 2`).complete(request(), entry(), ctx()), { code: "server_error", message: /bad option/ });
});

test("a timeout or cancellation ends the program", async () => {
  const pidFile = path.join(dir, "pid");
  const slow = fake(`fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`);
  const abort = new AbortController(), call = slow.complete(request(), entry(), ctx({ abort: abort.signal }));
  const cancelled = assert.rejects(call, { code: "timeout", retryable: false });
  while (!fs.existsSync(pidFile) || !fs.readFileSync(pidFile, "utf8")) await new Promise(resolve => setTimeout(resolve, 25));
  abort.abort();
  await cancelled;
  const pid = Number(fs.readFileSync(pidFile, "utf8")), alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  for (let i = 0; i < 80 && alive(); i++) await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(alive(), false);
  await assert.rejects(slow.complete(request(), entry(), ctx({ timeout_ms: 200 })), { code: "timeout", retryable: true });
});

test("max_processes limits how many run at once", async () => {
  const log = path.join(dir, "log");
  const adapter = fake(`fs.appendFileSync(${JSON.stringify(log)}, "+"); await new Promise(r => setTimeout(r, 150)); fs.appendFileSync(${JSON.stringify(log)}, "-"); reply("ok")`, CLAUDE_CODE, { max_processes: 2 });
  await Promise.all([1, 2, 3, 4, 5].map(() => adapter.complete(request(), entry(), ctx())));
  let now = 0, most = 0;
  for (const c of fs.readFileSync(log, "utf8")) most = Math.max(most, now += c === "+" ? 1 : -1);
  assert.equal(most, 2);
});

test("callers can't pass options, keys or addresses", async () => {
  const { registry } = createDefaultAdapterRegistry();
  for (const bad of [{ model: "--dangerously-skip-permissions" }, { model: "a b" }, { model: undefined }, { api_key_env: "OPENAI_API_KEY" }, { base_url: "https://example.com" }, ...["--dangerously-skip-permissions", "max", {}, ""].map(thinking_level => ({ params: { thinking_level } as any }))]) {
    assert.equal((await registry.get("claude_code")!.validate(entry(bad))).ok, false, JSON.stringify(bad));
    await assert.rejects(registry.get("claude_code")!.complete(request(), entry(bad), ctx()), { code: "invalid_request" });
  }
  await assert.rejects(registry.get("claude_code")!.complete(request({ params: { thinking_level: "--verbose" } as any }), entry(), ctx()), { code: "invalid_request" });
});

test("Claude Code starts without tools, saved sessions or the user's settings", () => {
  const args = (webSearch: boolean) => CLAUDE_CODE.args({ systemFile: "s.txt", webSearch }), value = (list: string[], flag: string) => list[list.indexOf(flag) + 1];
  assert.equal(value(args(false), "--tools"), "");
  assert.equal(value(args(false), "--setting-sources"), "");
  for (const flag of ["--safe-mode", "--strict-mcp-config", "--no-session-persistence"]) assert.ok(args(false).includes(flag), flag);
  assert.equal(value(args(true), "--tools"), "WebSearch");
});

test("operator settings are checked, and a program in the workspace is never started", async () => {
  for (const bad of [[], { web: true }, { web_search: "yes" }, { max_processes: 0 }, { paths: { claude_code: "claude" } }, { paths: { other: process.execPath } }]) assert.throws(() => localAgentConfig(bad), /local_agents/);
  const bin = path.join(dir, "bin"), file = path.join(bin, process.platform === "win32" ? "claude.exe" : "claude"), PATH = process.env.PATH;
  fs.mkdirSync(bin);
  fs.writeFileSync(file, "", { mode: 0o755 });
  process.env.PATH = bin;
  try {
    assert.equal((await new LocalAgentAdapter(CLAUDE_CODE).validate(entry())).ok, true);
    assert.match((await new LocalAgentAdapter(CLAUDE_CODE, {}, [dir]).validate(entry())).error!, /not found on PATH/);
  } finally { process.env.PATH = PATH; }
});

test("a swarm without a model names the installed Claude Code as a choice", async () => {
  const { coordinator } = createBuildingBlocksServer();
  await assert.rejects(coordinator.initSwarm({ request: "Fix the parser" } as any), /"provider":"claude_code"/);
});
