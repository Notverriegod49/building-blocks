import { it } from "node:test";
import assert from "node:assert/strict";
import { MockAdapter } from "../src/adapters/index.js";
import { liveSwarm } from "../scripts/live-swarm.js";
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

it("runs both teams in one workspace, reports their messages and checks the result independently", async () => {
  const r = await liveSwarm(entry, price, 3, mock());
  assert.equal(r.status, "delivered", r.failure_reason ?? JSON.stringify(r.issues));
  assert.equal(r.independent_test, "passed");
  assert.equal(r.test_file_unchanged, true);
  assert.equal(r.contracts.length, 1);
  assert(r.messages.some(m => m.kind === "interface_change" && m.from.startsWith("store")));
  assert(r.dollars > 0 && r.dollars < 3);
});

it("stops before a call that could pass the dollar cap", async () => {
  const r = await liveSwarm(entry, price, 0.06, mock());
  assert.notEqual(r.status, "delivered");
  assert(r.dollars <= 0.06, String(r.dollars));
  assert.match(JSON.stringify([r.failure_reason, r.errors, r.issues]), /cap/);
});
