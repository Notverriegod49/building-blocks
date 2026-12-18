const done = (n) => ["accepted", "done", "completed"].includes(n.status);
export function overview(data, esc, provider, status, icon, Workflow, Network) {
  const [root, ...all] = data.nodes;
  const specialists = all.filter((n) => n.tier === 2);
  const accepted = specialists.filter(done).length;
  const review = specialists.filter(
    (n) => n.status === "awaiting_review",
  ).length;
  const working = specialists.filter((n) =>
    ["working", "running"].includes(n.status),
  ).length;
  const summary = `<article class="mission"><div class="owner">${icon(Workflow, 20)} ${esc(root.title)} ${provider(root)}</div>
 <h2>${esc(root.work)}</h2><div class="counts"><strong>${working} working</strong><span>${review} in review</span><span>${accepted} of ${specialists.length} specialists done</span></div></article>`;
  return (
    summary +
    '<div class="teams">' +
    all
      .filter((n) => n.tier === 1)
      .map((lead) => {
        const group = specialists.filter((n) => n.teamId === lead.teamId);
        const complete = group.filter(done).length;
        return `<article style="--c:${lead.color}"><button class="jump" data-jump="${data.nodes.indexOf(lead)}" title="Focus this team in the graph">${icon(Network, 16)} ${esc(lead.team)} <small>${complete}/${group.length}</small></button>
 <div class="objective">${esc(lead.work)}</div>
 <div class="leader">${esc(lead.title)} · ${provider(lead)}</div>
 ${group.map((n) => `<button class="assignment" data-agent="${data.nodes.indexOf(n)}"><span><b>${esc(n.title)}</b><span>${esc(n.work)}</span></span>${status(n)}</button>`).join("")}</article>`;
      })
      .join("") +
    "</div>"
  );
}
