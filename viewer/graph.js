import { lifecycle, timeline } from "./observability.js";
import { partFiles, partResult } from "./process.js";
/** `process` comes from src/viewer/process.ts. Without it the graph shows only teams. */
export function graph(run, process = run?.process) {
  if (!run?.swarm_id || !run.teams || !run.blackboard)
    throw Error("Choose a Building Blocks swarm checkpoint.");
  const nodes = [],
    edges = [];
  const jobsOf = new Map();
  for (const task of Object.values(run.tasks || {})) {
    if (!jobsOf.has(task.agent_id)) jobsOf.set(task.agent_id, []);
    jobsOf.get(task.agent_id).push(task);
  }
  const working = new Map((process?.working || []).map((w) => [w.agent_id, w]));
  const teams = Object.values(run.teams);
  const titles = new Map(teams.flatMap((t) => [t.lead, ...(t.specialists || [])]).filter(Boolean).map((a) => [a.agent_id, a.title]));
  /** Titles of the agents whose unfinished work this task needs. */
  const waitsFor = (job) =>
    job?.status !== "pending_deps" ? [] : [...new Set((job.spec?.depends_on || [])
      .map((id) => run.tasks?.[id]).filter((t) => t && t.status !== "accepted").map((t) => titles.get(t.agent_id) || t.agent_id))];
  function add(agent, parent, team, tier, color, y) {
    const id = agent.agent_id;
    const jobs = (jobsOf.get(id) || []).sort(
      (a, b) =>
        Date.parse(a.updated_at || a.created_at) -
        Date.parse(b.updated_at || b.created_at),
    );
    const job = jobs.find((t) => t.status === "running") || jobs.at(-1);
    const alias =
      job?.produced_by?.alias ||
      job?.resolved_alias ||
      agent.resolved_alias ||
      agent.assigned_model ||
      "host";
    const model = run.config?.models?.[alias];
    const node = {
      id,
      title: agent.title,
      team: team?.name,
      teamId: team?.team_id,
      work:
        job?.spec?.objective ||
        (tier === 0 ? run.request : tier === 1 ? team?.mandate : null) ||
        "No recorded assignment",
      role: agent.role_id,
      tier,
      color,
      x: tier * 398,
      y,
      status: job?.status || agent.status || team?.status || run.phase,
      state: lifecycle(job?.status || agent.status || team?.status || run.phase),
      provider: job?.produced_by?.provider || model?.provider || alias,
      model: job?.produced_by?.model_used || model?.model || alias,
      alias,
      detail: agent.persona || team?.mandate || run.request,
      jobs,
      // What it does this moment. Leads and the orchestrator have no task of their own.
      live: working.get(id),
      waits: waitsFor(job),
    };
    if (node.live && tier < 2) {
      node.work = node.live.doing;
      node.state = { label: "Working", tone: "active" };
    }
    nodes.push(node);
    if (parent) edges.push({ from: parent.id, to: id, color });
    return node;
  }
  const root = add(
    run.orchestrator || { agent_id: "orchestrator", title: "Orchestrator" },
    null,
    null,
    0,
    "#b197ff",
    0,
  );
  // Side by side, so that a big swarm fills the screen instead of one tall column.
  const COLUMN = 298;
  let columns = 1;
  const rowsOf = (count) => Math.max(1, Math.ceil(count / columns));
  while (columns < 16 && teams.reduce((sum, t) => sum + rowsOf(t.specialists?.length || 0), 0) * 158 > (1200 + columns * COLUMN) / 1.3) columns++;
  let y = 0;
  const leads = new Map();
  teams.forEach((team, i) => {
    const color = ["#57d7ca", "#78adff", "#ffa975", "#ef92d2", "#d4de79"][
      i % 5
    ];
    const members = team.specialists || [];
    const lead = add(
      team.lead || {
        agent_id: team.team_id + "_lead",
        title: team.lead_title || team.name,
      },
      root,
      team,
      1,
      color,
      y + (rowsOf(members.length) - 1) * 79,
    );
    leads.set(team.team_id, lead.id);
    members.forEach((a, j) => {
      add(a, lead, team, 2, color, y + Math.floor(j / columns) * 158).x += (j % columns) * COLUMN;
    });
    y += rowsOf(members.length) * 158 + 28;
  });
  root.y = nodes.at(-1).y / 2;
  const REVIEW = "#c9b6ff";
  (process?.reviewers || []).forEach((r, i) => {
    const working = process.working.filter((w) => w.id === r.id);
    const label = r.blocking ? `${r.blocking} ${r.pass === "checks" ? "failed" : "to fix"}` : { active: "Working", done: "Done", bad: "Needs attention", waiting: "Waiting" }[r.state];
    const unit = { tasks: "tasks accepted", checks: "checks passed" }[r.pass] || "parts read";
    nodes.push({
      id: r.id,
      title: r.title,
      work: [`${r.done} of ${r.total} ${unit}`, ...working.map((w) => w.doing)].join(" · "),
      tier: 3,
      color: REVIEW,
      x: 3 * 398 + (columns - 1) * COLUMN,
      y: i * 158,
      status: r.state,
      state: { label, tone: r.state === "active" ? "review" : r.state === "waiting" ? "idle" : r.state },
      provider: r.provider,
      model: r.model,
      alias: r.alias,
      detail: `${r.done} of ${r.total} ${unit}`,
      jobs: [],
      parts: process.parts.filter((p) => p.node === r.id),
      findings: process.findings.filter((f) => f.node === r.id),
    });
    // Lines only to the work being read now, or that has something to fix.
    const linked = new Set();
    const link = (id, color) => id && !linked.has(id) && linked.add(id) && edges.push({ from: id, to: r.id, color });
    for (const f of process.findings)
      if (f.node === r.id && f.severity !== "minor") link(run.tasks?.[f.task_id]?.agent_id, "#ff8590");
    for (const p of process.parts)
      if (p.node === r.id && ["reading", "checking"].includes(p.status))
        for (const t of p.task_ids || []) link(run.tasks?.[t]?.agent_id, REVIEW);
    if (r.pass === "tasks") for (const w of working) link(w.agent_id, REVIEW);
  });
  const resolve = (id) =>
    id === "orchestrator"
      ? root.id
      : id?.startsWith("team:")
        ? leads.get(id.slice(5))
        : id;
  const events = timeline(run, {
    rootId: root.id,
    leadOf: (teamId) => leads.get(teamId),
    resolve,
  });
  // Reviewers of the combined work have no place in a team, so their node stands in for them.
  const stand = process?.nodes || {};
  for (const e of events) {
    if (Object.hasOwn(stand, e.from ?? "")) e.from = stand[e.from];
  }
  for (const p of process?.parts || [])
    if (p.finished_at)
      events.push({
        from: p.node,
        to: null,
        text: `${partFiles(p)} · ${partResult(p)}`,
        time: p.finished_at,
        type: "Combined review",
        kind: "review",
        evidence: { reviewer: p.reviewer, files: p.files, findings: p.findings, blocking: p.blocking },
      });
  events.sort((a, b) => Date.parse(b.time) - Date.parse(a.time));
  return { nodes, edges, events, process };
}
