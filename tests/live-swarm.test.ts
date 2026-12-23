import { it } from "node:test";
import assert from "node:assert/strict";
import { MockAdapter } from "../src/adapters/index.js";
import { dollarCap, liveSwarm, SCENARIOS } from "../scripts/live-swarm.js";
import { brief, withoutHostTools } from "../src/prompts/assembler.js";
import { sha256 } from "../src/tools/workspace.js";
import type { ToolCall } from "../src/types.js";

const SUBMIT = "__submit_structured_output";
const price = { input: 3, output: 15 };
const entry = { provider: "mock", model: "m" };
const NEW: Record<string, string> = {
  "store.mjs": `const items = { a: 1000, b: 250, c: 10, d: 20 };
export function getItem(id) { if (!(id in items)) throw new Error("Unknown item " + id); return { id, cents: items[id] }; }
export const listItems = () => Object.keys(items).map(getItem);`,
  "report.mjs": `import { getItem } from "./store.mjs";
export async function total(ids) { return "$" + (ids.reduce((n, id) => n + getItem(id).cents, 0) / 100).toFixed(2); }`,
  "audit.mjs": `import { listItems } from "./store.mjs";
export async function mostExpensive() { return listItems().reduce((a, b) => b.cents > a.cents ? b : a).id; }
export async function averagePrice() { const l = listItems(); return "$" + (l.reduce((n, i) => n + i.cents, 0) / l.length / 100).toFixed(2); }`,
};
function mock(prompts: string[] = []) {
  const turns = new Map<string, number>();
  return new MockAdapter("mock", (req, _entry, ctx) => {
    const text = (req.messages[0].content[0] as { text: string }).text;
    if (ctx.tier === "specialist") {
      prompts.push(text);
      const file = /Edit (\S+)/.exec(text)![1];
      const turn = (turns.get(ctx.task_id!) ?? 0) + 1;
      turns.set(ctx.task_id!, turn);
      const call = (name: string, input: object): ToolCall => ({ id: `c${turn}`, name, input: input as Record<string, unknown> });
      const { sha256 } = turn === 2 ? JSON.parse((req.messages.find(m => m.role === "tool")!.content[0] as { text: string }).text) : { sha256: "" };
      return { stop_reason: "tool_use", tool_calls: [turn === 1 ? call("fs_read", { path: file })
        : turn === 2 ? call("fs_write", { path: file, content: NEW[file], expected_sha256: sha256 })
        : call(SUBMIT, { status: "complete", deliverable: { file }, assumptions: [], needs: [], self_check: { passed: true, notes: "" },
          ...(file === "store.mjs" ? { updates: [{ kind: "interface_change", body: "price is now cents" }] } : {}) })] };
    }
    const context = JSON.parse(text.split("# CONTEXT (JSON)\n")[1]);
    const json = text.includes("REQUEST: PLAN") ? { action: "approve_suggested", rationale: "ok" }
      : text.includes("REQUEST: REVIEW") ? { verdict: "accept", feedback: [], rationale: "ok" }
      : ctx.tier === "team_lead" ? { action: "dispatch_tasks", rationale: "ok", tasks: (ctx.team_id === "store" ? ["store.mjs"] : ["report.mjs", "audit.mjs"])
        .map((file, i) => ({ specialist_role: `${ctx.team_id}_coder`, agent_id: context.specialists[i].agent_id, objective: `Edit ${file}`, output_spec: "JSON", acceptance: ["ok"] })) }
      : { action: "deliver", rationale: "ok", gate_results: [] };
    return { json, text: JSON.stringify(json) };
  });
}

it("gives each agent only instructions it can follow", async () => {
  const seen: Record<string, string> = {};
  const answer = mock();
  const adapter = new MockAdapter("mock", async (req, model, ctx) => {
    const text = (req.messages[0].content[0] as { text: string }).text;
    seen[ctx.tier + (text.includes("REQUEST: REVIEW") ? "_review" : "")] = req.system;
    return answer.complete(req, model, ctx);
  });
  const r = await liveSwarm(entry, price, 3, adapter);
  assert.equal(r.status, "delivered", r.failure_reason ?? "");
  for (const tier of ["orchestrator", "team_lead", "team_lead_review"]) assert.doesNotMatch(seen[tier], /swarm_|\[L6\]/, tier);
  assert.match(seen.team_lead, /Break your mandate/);
  assert.doesNotMatch(seen.team_lead_review, /Break your mandate/);
  assert.match(seen.orchestrator, /Token budget: 2000000/);
  assert.match(seen.specialist, /Send peer_update\(/);
  assert.doesNotMatch(seen.specialist, /Return ONLY|Add updates:/);
  assert.match(seen.specialist, /# \[L2\] CONTEXT\n.*\w…\n/);
});

it("runs both teams in one workspace, reports their messages and checks the result independently", async () => {
  const r = await liveSwarm(entry, price, 3, mock());
  assert.equal(r.status, "delivered", r.failure_reason ?? JSON.stringify(r.issues));
  assert.equal(r.independent_test, "passed");
  assert.equal(r.test_file_unchanged, true);
  assert.equal(r.contracts.length, 1);
  assert(r.messages.some(m => m.kind === "interface_change" && m.from.startsWith("store")));
  assert(r.dollars > 0 && r.dollars < 3);
});

it("merges two agents' edits to one file from private copies", async () => {
  const { files } = SCENARIOS["same-file"];
  const fixes = [["text.toLowerCase().replace(\" \", \"-\")", "(text.toLowerCase().match(/[a-z0-9]+/g) ?? []).join(\"-\")"],
    ["Math.round(text.split(\" \").length / 200)", "Math.ceil((text.match(/\\S+/g) ?? []).length / 200)"]];
  const turns = new Map<string, number>();
  let coder = "", integrate = "";
  const adapter = new MockAdapter("mock", (req, _entry, ctx) => {
    const text = (req.messages[0].content[0] as { text: string }).text;
    if (ctx.tier === "specialist") {
      const turn = (turns.get(ctx.task_id!) ?? 0) + 1;
      turns.set(ctx.task_id!, turn);
      coder = req.system;
      const [from, to] = fixes[Number(/Fix (\d)/.exec(text)![1])];
      const content = files["text.mjs"].replace(from, to);
      return { stop_reason: "tool_use", tool_calls: [turn === 1
        ? { id: "w", name: "fs_write", input: { path: "text.mjs", content, expected_sha256: sha256(files["text.mjs"]) } }
        : { id: "s", name: SUBMIT, input: { status: "complete", deliverable: {}, assumptions: [], needs: [], self_check: { passed: true, notes: "" } } }] };
    }
    if (text.includes("REQUEST: INTEGRATE")) integrate = text;
    const json = text.includes("REQUEST: PLAN") ? { action: "approve_suggested", rationale: "ok" }
      : text.includes("REQUEST: REVIEW") ? { verdict: "accept", feedback: [], rationale: "ok" }
      : ctx.tier === "team_lead" ? { action: "dispatch_tasks", rationale: "ok", tasks: [0, 1].map(i => ({ specialist_role: "text_coder",
        agent_id: JSON.parse(text.split("# CONTEXT (JSON)\n")[1]).specialists[i].agent_id, objective: `Fix ${i}`, output_spec: "JSON", acceptance: ["ok"] })) }
      : { action: "deliver", rationale: "ok", summary: "Both fixed.", gate_results: [] };
    return { json, text: JSON.stringify(json) };
  });
  const r = await liveSwarm(entry, price, 3, adapter, SCENARIOS["same-file"]);
  assert.equal(r.status, "delivered", r.failure_reason ?? JSON.stringify(r.issues));
  assert.equal(r.independent_test, "passed");
  assert.deepEqual(r.tasks.map(t => t.changes?.merged_revision).sort(), [1, 2]);
  assert.equal(r.pull_request?.problem, undefined);
  assert.match(r.pull_request!.body!, /## Summary\n\nBoth fixed\./);
  assert.match(integrate, /"accepted_work":\[\{"team_id":"text","objective":"Fix 0","files":\["text\.mjs"\]\}/);
  assert.match(coder, /private copy/);
  assert.doesNotMatch(coder, /may share this workspace/);
  assert.equal(r.pull_request?.title, "Fix both functions in text.mjs so they match their comments");
  assert.match(r.branch_log!, /^text: 2 accepted tasks[\s\S]*text\.mjs/);
});

it("reserves more than any tokenizer could count and keeps the reservation when usage is a guess", async () => {
  const usage = { input_tokens: 10, output_tokens: 1, estimated: true };
  const { wrapped, usage: spent } = dollarCap(new MockAdapter("mock", () => ({ text: "ok", usage })), price, 0.1);
  const ctx = { tier: "specialist", abort: new AbortController().signal } as never;
  const req = (text: string) => ({ system: "", messages: [{ role: "user" as const, content: [{ type: "text" as const, text }] }], params: { max_tokens: 100 } });
  await wrapped.complete(req("hi"), entry, ctx);
  assert(spent.spent > 0.006, String(spent.spent));
  await assert.rejects(wrapped.complete(req("界".repeat(11_000)), entry, ctx), /cap/);
});

it("runs the independent check without this process's environment", async () => {
  process.env.LIVE_SWARM_CANARY = "secret-canary";
  const store = NEW["store.mjs"];
  NEW["store.mjs"] += '\nif (process.env.LIVE_SWARM_CANARY) throw new Error("leaked");';
  try { assert.equal((await liveSwarm(entry, price, 3, mock())).independent_test, "passed"); }
  finally { NEW["store.mjs"] = store; delete process.env.LIVE_SWARM_CANARY; }
});

it("stops before a call that could pass the dollar cap", async () => {
  const r = await liveSwarm(entry, price, 0.06, mock());
  assert.notEqual(r.status, "delivered");
  assert(r.dollars <= 0.06, String(r.dollars));
  assert.match(JSON.stringify([r.failure_reason, r.errors, r.issues]), /cap/);
});

it("removes only the server's own tool instructions and never splits a character", () => {
  const line = "\n3. Dispatch tasks via `swarm_dispatch` (parallel)";
  assert.equal(withoutHostTools("Explain via `swarm_dispatch`" + line), "Explain via `swarm_dispatch`\n3. Dispatch tasks (parallel)");
  assert.equal(brief("ab\u{1F600}xyz", 4), "ab…");
  assert.equal(brief("one two three", 9), "one two…");
});
