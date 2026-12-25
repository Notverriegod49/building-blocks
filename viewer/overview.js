const tone = (n) => n.state?.tone;
const done = (n) =>
  tone(n) ? tone(n) === "done" : ["accepted", "done", "completed"].includes(n.status);
const executing = (n) =>
  tone(n) ? tone(n) === "active" : ["working", "running", "active"].includes(n.status);
const reviewing = (n) =>
  tone(n) ? tone(n) === "review" : ["awaiting_review", "revision_requested"].includes(n.status);
const blocked = (n) =>
  tone(n) ? tone(n) === "bad" : ["blocked", "failed", "rejected"].includes(n.status);
const waiting = (n) =>
  tone(n) ? tone(n) === "wait" : ["queued", "pending_deps", "frozen_budget"].includes(n.status);
export function overview(data, esc, provider, status, icon, Workflow, Network) {
  const [root, ...all] = data.nodes;
  const specialists = all.filter((n) => n.tier === 2);
  const accepted = specialists.filter(done).length;
  const review = specialists.filter(reviewing).length;
  const working = specialists.filter(executing).length;
  const stuck = specialists.filter(blocked).length;
  const queued = specialists.filter(waiting).length;
  const summary = `<article class="mission"><div class="owner">${icon(Workflow, 20)} ${esc(root.title)} ${provider(root)}</div>
 <h2>${esc(root.work)}</h2><div class="counts"><strong>${working} executing</strong><span>${review} in review</span>${queued ? `<span class="queued">${queued} queued</span>` : ""}${stuck ? `<span class="stuck">${stuck} blocked or failed</span>` : ""}<span>${accepted} of ${specialists.length} specialists done</span></div></article>`;
  const reviews = (group) =>
    group.length
      ? `<article style="--c:${group[0].color}"><button class="jump" data-jump="${data.nodes.indexOf(group[0])}" title="Focus the reviews in the graph">${icon(Network, 16)} Reviews and checks</button>
 ${group.map((n) => `<button class="assignment" data-agent="${data.nodes.indexOf(n)}"><span><b>${esc(n.title)}</b><span>${esc(n.work)}</span></span>${status(n)}</button>`).join("")}</article>`
      : "";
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
    reviews(all.filter((n) => n.tier === 3)) +
    "</div>"
  );
}
