import { liveStep } from "./steps.js";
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
/** The line under an assignment while its agent works on it. The page fills in the time. */
export const stepLine = (n, esc) => {
  const [first, ...more] = n.waits || [];
  if (!n.live && first) return `<em class="step waiting">${esc(`Waiting for ${first}${more.length ? ` and ${more.length} more` : ""}`)}</em>`;
  const step = liveStep(n.live);
  return step ? `<em class="step ${esc(n.live.state ?? "")}">${esc(step)}${n.live.state && n.live.since ? ` <time data-since="${esc(n.live.since)}"></time>` : ""}</em>` : "";
};
/** As [key, html], so that only the parts that changed are drawn again. */
export function overview(data, esc, provider, status, icon, Workflow, Network) {
  const [root, ...all] = data.nodes;
  const specialists = all.filter((n) => n.tier === 2);
  const members = new Map();
  for (const n of specialists) {
    if (!members.has(n.teamId)) members.set(n.teamId, []);
    members.get(n.teamId).push(n);
  }
  const accepted = specialists.filter(done).length;
  const review = specialists.filter(reviewing).length;
  const working = specialists.filter(executing).length;
  const index = new Map(data.nodes.map((n, i) => [n, i]));
  const stuck = specialists.filter(blocked).length;
  const queued = specialists.filter(waiting).length;
  const row = (n) => `<button class="assignment${n.live ? " busy" : ""}" data-key="${esc(n.id)}" data-agent="${index.get(n)}"><span><b>${esc(n.title)}</b><span>${esc(n.work)}</span>${n.tier < 3 ? stepLine(n, esc) : ""}</span>${status(n)}</button>`;
  const summary = `<article class="mission"><div class="owner">${icon(Workflow, 20)} ${esc(root.title)} ${provider(root)}</div>
 <h2>${esc(root.work)}</h2><div class="counts"><strong>${working} executing</strong><span>${review} in review</span>${queued ? `<span class="queued">${queued} queued</span>` : ""}${stuck ? `<span class="stuck">${stuck} blocked or failed</span>` : ""}<span>${accepted} of ${specialists.length} specialists done</span></div></article>`;
  const reviews = (group) =>
    group.length
      ? `<article style="--c:${group[0].color}"><button class="jump" data-jump="${index.get(group[0])}" title="Focus the reviews in the graph">${icon(Network, 16)} Reviews and checks</button>
 ${group.map(row).join("")}</article>`
      : "";
  const teams = all
      .filter((n) => n.tier === 1)
      .map((lead) => {
        const group = members.get(lead.teamId) || [];
        const complete = group.filter(done).length;
        return [lead.id, `<article style="--c:${lead.color}"><button class="jump" data-jump="${index.get(lead)}" title="Focus this team in the graph">${icon(Network, 16)} ${esc(lead.team)} <small>${complete}/${group.length}</small></button>
 <div class="objective">${esc(lead.work)}</div>
 <div class="leader">${esc(lead.title)} · ${provider(lead)}${lead.live ? status(lead) : ""}</div>
 ${group.map(row).join("")}</article>`];
      });
  const last = reviews(all.filter((n) => n.tier === 3));
  return { summary, teams: last ? [...teams, ["reviews", last]] : teams };
}
