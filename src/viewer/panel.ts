import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { redactData } from "../security.js";
import type { Activities } from "../swarm/activity.js";
import type { AgentInstance, SwarmRecord } from "../types.js";
import { processView } from "./process.js";

/** MCP Apps: a host that declares this extension can show the page inside the chat. */
export const UI_EXTENSION = "io.modelcontextprotocol/ui";
export const PANEL_MIME = "text/html;profile=mcp-app";
export const PANEL_URI = "ui://building-blocks/swarm.html";
/** Attach to tools that start a swarm, so the host shows the panel with their result. */
export const PANEL_TOOL_META = { ui: { resourceUri: PANEL_URI } };

/** Same depth from src/viewer and dist/viewer. */
const PAGE = new URL("../../viewer/panel.html", import.meta.url);
const TEXT = 200;
const RECENT = 40;
/** The panel shows what agents say and decide. Model calls and bookkeeping stay in the full viewer. */
const SHOWN_EVENTS = new Set(["merge_blocked", "swarm_delivered", "swarm_terminated", "autonomy_awaiting_human", "autonomy_delivery_refused",
  "contract_changed", "contract_change_proposed"]);

export const readPanel = () => fs.promises.readFile(fileURLToPath(PAGE), "utf8");

/** A small, redacted record for the panel, which asks for it every few seconds through the chat client. */
export function panelRecord(sw: SwarmRecord, activities?: Activities): unknown {
  const agent = (a: AgentInstance | undefined) => a && {
    agent_id: a.agent_id, title: a.title, status: a.status, resolved_alias: a.resolved_alias, assigned_model: a.assigned_model,
  };
  const process = processView(sw, activities);
  // The newest results are enough here. Findings and earlier pieces stay in the full viewer.
  const parts = process.parts.filter(part => part.finished_at).sort((a, b) => a.finished_at! < b.finished_at! ? -1 : 1).slice(-10)
    .map(({ files, task_ids: _, ...part }) => ({ ...part, files: files.slice(0, 1), more: files.length - 1 }));
  // Reviews and checks first, so that a large team can't push them out.
  const review = (id: string) => Number(id.startsWith("review:"));
  const working = [...process.working].sort((a, b) => review(b.id) - review(a.id)).slice(0, RECENT);
  // Cut after redaction, so that half a secret can't slip through.
  return trim(redactData({
    swarm_id: sw.swarm_id,
    request: sw.request,
    phase: sw.phase,
    awaiting_human: (sw.blackboard.kv.autonomy as { status?: string } | undefined)?.status === "awaiting_human",
    config: { models: Object.fromEntries(Object.entries(sw.config.models).map(([alias, { provider, model }]) => [alias, { provider, model }])) },
    orchestrator: agent(sw.orchestrator),
    teams: Object.fromEntries(Object.values(sw.teams).map(team => [team.team_id, {
      team_id: team.team_id, name: team.name, lead_title: team.lead_title, mandate: team.mandate, status: team.status,
      lead: agent(team.lead), specialists: team.specialists.map(agent),
    }])),
    tasks: Object.fromEntries(Object.values(sw.tasks).map(task => [task.task_id, {
      task_id: task.task_id, agent_id: task.agent_id, team_id: task.team_id, status: task.status, resolved_alias: task.resolved_alias,
      produced_by: task.produced_by && { alias: task.produced_by.alias, provider: task.produced_by.provider, model_used: task.produced_by.model_used },
      created_at: task.created_at, updated_at: task.updated_at, spec: { objective: task.spec.objective },
    }])),
    blackboard: {
      messages: sw.blackboard.messages.slice(-RECENT).map(({ message_id, from, from_team, to, subject, body, timestamp }) =>
        ({ message_id, from, from_team, to, subject, body, timestamp })),
    },
    reviews: Object.values(sw.tasks).flatMap(task => task.reviews.map(review => ({
      team_id: task.team_id, agent_id: task.agent_id, verdict: review.verdict, feedback: review.feedback[0], timestamp: review.timestamp,
    }))).sort((a, b) => a.timestamp < b.timestamp ? -1 : 1).slice(-RECENT),
    events: sw.events.filter(event => SHOWN_EVENTS.has(event.type)).slice(-RECENT)
      .map(({ type, timestamp }) => ({ type, timestamp, payload: {} })),
    calls: sw.call_logs.length,
    process: { ...process, parts, findings: [], nodes: {}, working, working_total: process.working.length },
  }));
}

function trim(value: unknown): unknown {
  if (typeof value === "string") return value.slice(0, TEXT);
  if (Array.isArray(value)) return value.map(trim);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, trim(item)]));
}
