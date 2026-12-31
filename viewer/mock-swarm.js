// A server with a mock provider that works at a watchable speed, for the browser checks.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createDefaultAdapterRegistry } from "../dist/adapters/index.js";
import { MockAdapter } from "../dist/adapters/mock.js";
import { createBuildingBlocksServer } from "../dist/server.js";

const checkpoints = mkdtempSync(join(tmpdir(), "building-blocks-viewer-"));
process.env.BUILDING_BLOCKS_CHECKPOINT_DIR = checkpoints;
const workspace = join(checkpoints, "workspace");
mkdirSync(workspace);
writeFileSync(join(workspace, "notes.md"), "# Notes\n");
// The combined review asks for one fix, then finds the work clean.
let fixed = false;
const { registry } = createDefaultAdapterRegistry();
registry.register(
  new MockAdapter("mock", async (req, _, ctx) => {
    await wait((300 + Math.random() * 1200) * Number(process.env.MOCK_PACE || 1));
    // With a workspace, specialists read, edit and run a command before they report.
    if (ctx.tier === "specialist" && req.tools?.some((t) => t.name === "fs_write")) {
      const steps = [["fs_read", { path: "notes.md" }], ["fs_write", { path: `${ctx.agent_id}.md`, content: "Done" }], ["run_command", { name: "check" }]];
      const step = steps[req.messages.filter((m) => m.role === "assistant").length];
      if (step) return { text: "", tool_calls: [{ id: "call", name: step[0], input: step[1] }], stop_reason: "tool_use" };
    }
    const text = req.messages.at(-1).content[0].text;
    const kind =
      ctx.tier === "specialist"
        ? "SPECIALIST"
        : text.match(/# DECISION REQUEST: (\w+)/)[1];
    const context =
      kind === "SPECIALIST"
        ? {}
        : JSON.parse(text.split("# CONTEXT (JSON)\n")[1]);
    // The panel reads once a second, so a review has to last longer than that to be seen.
    if (kind === "CHANGE_REVIEW") await wait(1500);
    const json = {
      PLAN: () => ({ action: "approve_suggested", rationale: "Covers the request" }),
      DECOMPOSE: () => ({
        action: "dispatch_tasks",
        rationale: "Independent parts",
        tasks: context.specialists.map((a, i) => ({
          specialist_role: a.role_id,
          agent_id: a.agent_id,
          objective: `Build part ${i + 1} of ${context.team_id}`,
          output_spec: "TypeScript module",
          acceptance: ["Has tests"],
          ...(i ? { depends_on_local: [0] } : {}),
        })),
      }),
      REVIEW: () => ({ verdict: "accept", feedback: [], rationale: "Meets the criteria" }),
      REVIEW_BATCH: () => ({
        reviews: context.tasks.map(({ task_id, attempt }) => ({ task_id, attempt, verdict: "accept", feedback: [], rationale: "Meets the criteria" })),
      }),
      FOLLOW_UP: () => ({ action: "team_complete", rationale: "Done" }),
      INTEGRATE: () => ({
        action: "deliver",
        rationale: "All teams finished",
        gate_results: context.gates.map((g) => ({ gate_id: g.gate_id, passed: true, notes: "Checked" })),
      }),
      SPECIALIST: () => ({
        status: "complete",
        deliverable: { summary: fixed ? "Fixed" : "Finished" },
        updates: [{ kind: "interface_change", body: "The parser now returns null for blank rows." }],
        assumptions: [],
        needs: [],
        self_check: { passed: true, notes: "" },
      }),
      CHANGE_REVIEW: () => {
        // The second step asks which findings hold up.
        if (context.candidates) {
          fixed = true;
          return { confirmed: context.candidates.map((_, i) => i) };
        }
        const { files, pass } = context.context;
        const line = files[0].text.split("\n")[0];
        return { findings: pass === "security" && !fixed ? [{ file: files[0].file, line: 1, severity: "major", claim: "Input reaches the parser unchecked", evidence: line, suggested_fix: "Check it first" }]
          : pass === "tests" ? [{ file: files[0].file, line: 1, severity: "minor", claim: "No test for blank rows", evidence: line, suggested_fix: "Add one" }] : [] };
      },
    }[kind]();
    return { text: JSON.stringify(json), json };
  }),
);
export const opened = [];
const { server } = createBuildingBlocksServer({
  adapters: registry,
  execution: { root: workspace, commands: { check: { argv: [process.execPath, "-e", "setTimeout(() => {}, 700)"] } } },
  viewer: { mode: "open", open: (url) => opened.push(url), log: () => {} },
});
export const client = new Client(
  { name: "viewer-check", version: "1" },
  { capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: process.env.NO_PANEL ? [] : ["text/html;profile=mcp-app"] } } } },
);
const [near, far] = InMemoryTransport.createLinkedPair();
await server.connect(far);
await client.connect(near);
export const call = async (name, args) => {
  const res = await client.callTool({ name, arguments: args });
  assert(!res.isError, res.content[0].text);
  return JSON.parse(res.content[0].text);
};
export const start = (request, extra = {}) =>
  call("swarm_run_autonomous", {
    request,
    background: true,
    profile_hint: "software_project",
    ...extra,
    models: { mock: { provider: "mock", model: "mock-fast", capabilities: { tool_calling: true } } },
    model_bindings: {
      tiers: { orchestrator: "mock", team_lead: "mock", specialist: "mock" },
    },
  });
export async function finish() {
  await client.close();
  // A command that is still stopping can hold its folder for a moment on Windows.
  rmSync(checkpoints, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
}
