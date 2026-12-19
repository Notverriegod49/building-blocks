import { lifecycle, timeline } from "./observability.js";
export function graph(run) {
  if (!run?.swarm_id || !run.teams || !run.blackboard)
    throw Error("Choose a Building Blocks swarm checkpoint.");
  const nodes = [],
    edges = [];
  const tasks = Object.values(run.tasks || {});
  const teams = Object.values(run.teams);
  function add(agent, parent, team, tier, color, y) {
    const id = agent.agent_id;
    const jobs = tasks
      .filter((t) => t.agent_id === id)
      .sort(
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
    };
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
      y + Math.max(0, members.length - 1) * 79,
    );
    leads.set(team.team_id, lead.id);
    members.forEach((a, j) => add(a, lead, team, 2, color, y + j * 158));
    y += Math.max(1, members.length) * 158 + 28;
  });
  root.y = nodes.at(-1).y / 2;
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
  return { nodes, edges, events };
}
