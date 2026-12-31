// The swarm panel that chat clients show inside a conversation (MCP Apps).
// The chat client is the only connection: this page asks it to read the
// server's `swarm://{id}/live/{since}` resource.
import { graph } from "./graph.js";
import { asStopped, showStrip, tickTimes } from "./process.js";
import { morph, morphList } from "./morph.js";
import { liveStep } from "./steps.js";
import { applyPatch } from "../src/viewer/delta.ts";

const $ = (s) => document.querySelector(s);
const esc = (s) =>
  String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

document.body.innerHTML = `
<header><div><h1 id="title">Swarm</h1><p id="counts" aria-live="off"></p></div>
<div class="actions"><button id="expand" hidden>Expand</button><button id="full" hidden>Open full viewer</button></div></header>
<p id="note" role="status">Connecting to the swarm…</p>
<div id="process"></div>
<div id="detail" hidden></div>
<div id="teams"></div>
<section id="activity" hidden><h2>Latest activity</h2><ul id="feed"></ul></section>`;

// ---- Chat client connection ----
let nextId = 1,
  context = {},
  capabilities = {};
const pending = new Map();
const send = (message) =>
  parent.postMessage({ jsonrpc: "2.0", ...message }, "*");
const notify = (method, params = {}) => send({ method, params });
function request(method, params) {
  const id = nextId++;
  send({ id, method, params });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(Error("The chat client did not answer."));
    }, 20000);
    pending.set(id, { resolve, reject, timer });
  });
}
addEventListener("message", ({ source, data }) => {
  if (source !== parent || data?.jsonrpc !== "2.0") return;
  if (data.method === undefined) {
    const call = pending.get(data.id);
    if (!call) return;
    pending.delete(data.id);
    clearTimeout(call.timer);
    if (data.error) call.reject(Error(data.error.message));
    else call.resolve(data.result ?? {});
  } else if (data.method === "ui/notifications/tool-input") {
    input = data.params?.arguments;
    start();
  } else if (data.method === "ui/notifications/tool-result") {
    result = data.params;
    start();
  } else if (data.method === "ui/notifications/host-context-changed") {
    context = { ...context, ...data.params };
    applyContext();
  } else if (data.method === "ui/resource-teardown") {
    stopped = true;
    clearTimeout(timer);
    observer.disconnect();
    for (const call of pending.values()) clearTimeout(call.timer);
    pending.clear();
    send({ id: data.id, result: {} });
  } else if (data.id !== undefined) {
    if (data.method === "ping") send({ id: data.id, result: {} });
    else send({ id: data.id, error: { code: -32601, message: "Method not found" } });
  }
});
function applyContext() {
  const root = document.documentElement;
  if (["light", "dark"].includes(context.theme)) root.style.colorScheme = context.theme;
  for (const [key, value] of Object.entries(context.styles?.variables ?? {}))
    if (key.startsWith("--") && value) root.style.setProperty(key, value);
  const full = context.displayMode === "fullscreen";
  document.body.classList.toggle("fullscreen", full);
  $("#expand").textContent = full ? "Collapse" : "Expand";
  $("#expand").hidden = !context.availableDisplayModes?.includes("fullscreen");
}

// ---- Following one swarm ----
let input,
  result,
  id,
  version = -1,
  data,
  run,
  url,
  selected,
  timer,
  stopped = false,
  wait = 1000,
  failures = 0,
  job,
  reason;
const FAST = 1000,
  SLOW = 4000;
const note = (text) => {
  $("#note").textContent = text;
  $("#note").hidden = !text;
};
/** The job comes first: it can end without its swarm changing. */
function findId() {
  for (const part of result?.content ?? []) {
    try {
      const value = JSON.parse(part.text);
      const found = value.job_id ?? value.swarm_id;
      if (typeof found === "string") return found;
    } catch {
      /* Not JSON, or shortened by the client. */
    }
  }
  const text = JSON.stringify(result ?? "").replaceAll("\\", "");
  const found = /"(?:swarm|job)_id"\s*:\s*"([\w-]+)"/.exec(text);
  if (found) return found[1];
  return typeof input?.swarm_id === "string" ? input.swarm_id : undefined;
}
function start() {
  if (id || !result) return;
  id = findId();
  if (result.isError || !id) {
    note(result.isError ? "The swarm didn't start." : "This result has no swarm to show.");
    return;
  }
  poll();
}
let polling = false,
  again = false;
/** One read at a time, so an older answer can't replace a newer one. */
async function poll() {
  clearTimeout(timer);
  if (stopped || document.hidden) return;
  if (polling) {
    again = true;
    return;
  }
  polling = true;
  try {
    await read();
  } finally {
    polling = false;
  }
  if (stopped || finished()) return;
  timer = setTimeout(poll, again ? 0 : wait);
  again = false;
}
async function read() {
  try {
    const { contents } = await request("resources/read", {
      uri: `swarm://${encodeURIComponent(id)}/live/${run ? "d" : ""}${version}`,
    });
    if (stopped) return;
    const next = JSON.parse(contents[0].text);
    const lost = failures >= 2;
    failures = 0;
    job = next.job;
    reason = next.reason;
    if (next.run || next.patch) {
      version = next.version;
      run = next.patch ? applyPatch(run, next.patch) : next.run;
      url = next.viewer_url;
      wait = FAST;
    } else wait = Math.min(SLOW, wait * 1.3);
    if (next.run || next.patch || lost || ended()) render();
    else if (!run) note(job === "queued" ? "Waiting for a free slot…" : "Starting the swarm…");
  } catch {
    if (stopped) return;
    wait = SLOW;
    if (++failures >= 2)
      note(
        run
          ? "Not connected. Showing the last state."
          : "This swarm is no longer in this session.",
      );
  }
}
const over = () => ["DELIVER", "TERMINATED"].includes(run?.phase);
/** The run ended early. The swarm itself can still say it is working. */
const ended = () => ["failed", "cancelled", "timed_out"].includes(job);
const finished = () => over() || ended();
document.addEventListener("visibilitychange", () => {
  if (id && !document.hidden && !finished()) poll();
});

// ---- Drawing ----
const TONES = [
  ["active", "working"],
  ["review", "in review"],
  ["wait", "waiting"],
  ["bad", "blocked or failed"],
  ["done", "done"],
];
const VERDICTS = { accept: "Accepted", revise: "Asked for changes", reject: "Rejected" };
const PHASES = {
  DELIVER: "Delivered",
  TERMINATED: "Stopped",
  INIT: "Starting",
  CLASSIFY: "Starting",
  PLAN: "Planning",
  CONTRACT: "Planning",
  SPAWN: "Forming teams",
  EXECUTE: "Working",
  REVIEW: "Reviewing",
  INTEGRATE: "Integrating",
  FINAL_GATE: "Final checks",
};
const nodeOf = (agent) => data.nodes.find((n) => n.id === agent);
function activity() {
  const lead = (team) => data.nodes.find((n) => n.tier === 1 && n.teamId === team)?.id;
  const reviews = (run.reviews || []).map((r) => ({
    from: lead(r.team_id),
    to: r.agent_id,
    text: [VERDICTS[r.verdict] || r.verdict, r.feedback].filter(Boolean).join(" · "),
    time: r.timestamp,
    kind: "review",
  }));
  return data.events
    .filter((e) => e.kind !== "task" && e.type !== "Team spawned")
    .map((e) => (e.kind === "message" || e.type === "Combined review" ? e : { ...e, text: e.type }))
    .concat(reviews)
    .sort((a, b) => Date.parse(b.time) - Date.parse(a.time));
}
const agent = (n, dots) => `<button class="agent ${n.state.tone}${dots ? " dot" : ""}${n.id === selected ? " chosen" : ""}" data-agent="${esc(n.id)}"
 title="${esc(n.title)} · ${esc(n.state.label)}" aria-label="${esc(n.title)}, ${esc(n.state.label)}" aria-pressed="${n.id === selected}"><i></i>${dots ? "" : `<span>${esc(n.title)}</span>${n.tier < 3 && liveStep(n.live) ? `<em>${esc(liveStep(n.live))}</em>` : ""}`}</button>`;
const reviews = (group) =>
  group.length
    ? `<article style="--c:${group[0].color}"><h2><span>Reviews and checks</span></h2><div class="agents">${group.map((n) => agent(n)).join("")}</div></article>`
    : "";
const outcome = () =>
  reason ||
  { cancelled: "This run was cancelled.", timed_out: "This run took too long and was stopped." }[job] ||
  "This run failed.";
function render() {
  if (!run) return note(outcome());
  const stoppedEarly = ended() && !over();
  const process = stoppedEarly && run.process ? asStopped(run.process) : run.process;
  data = graph(run, process);
  const [root, ...rest] = data.nodes;
  const agents = data.nodes.filter((n) => n.tier < 3).length;
  showStrip($("#process"), process, document.body.classList.contains("fullscreen") ? 12 : 3);
  const workers = rest.filter((n) => n.tier === 2);
  // Names stop fitting on large swarms. Dots still show every agent.
  const dots = workers.length > 60;
  $("#title").textContent = run.request;
  morph($("#counts"),
    `<b class="phase ${stoppedEarly || run.phase === "TERMINATED" ? "bad" : over() ? "done" : "active"}">${esc(stoppedEarly ? "Stopped" : PHASES[run.phase] || run.phase)}</b>` +
    `<span>${agents} agent${agents === 1 ? "" : "s"}</span>` +
    TONES.map(([tone, label]) => {
      const n = workers.filter((w) => w.state.tone === tone).length;
      return n ? `<span class="${tone}"><i></i>${n} ${label}</span>` : "";
    }).join(""));
  note(stoppedEarly ? outcome() : run.process?.not_running ? "The server that ran this swarm has stopped. This is its last saved state." : run.awaiting_human ? "The swarm needs an answer from you. Check the chat." : workers.length || over() ? "" : "The orchestrator is planning. Teams appear here when they start.");
  const last = reviews(rest.filter((n) => n.tier === 3));
  morphList($("#teams"), [["root", `<div class="root">${agent(root)}</div>`],
    ...rest
      .filter((n) => n.tier === 1)
      .map((lead) => {
        const team = workers.filter((n) => n.teamId === lead.teamId);
        const done = team.filter((n) => n.state.tone === "done").length;
        return [lead.id, `<article style="--c:${lead.color}"><h2><span>${esc(lead.team)}</span><small>${done}/${team.length}</small></h2>
<div class="bar"><i style="width:${team.length ? (done / team.length) * 100 : 0}%"></i></div>
<div class="lead">${agent(lead)}</div><div class="agents${dots ? " dots" : ""}">${team.map((n) => agent(n, dots)).join("")}</div></article>`];
      }), ...(last ? [["reviews", last]] : [])]);
  const items = activity();
  $("#activity").hidden = !items.length;
  morph($("#feed"), items
    .slice(0, document.body.classList.contains("fullscreen") ? 30 : 4)
    .map((e) => {
      const [from, to] = [e.from, e.to].map((x) => esc(nodeOf(x)?.title ?? ""));
      return `<li><b>${from && to ? `${from} → ${to}` : from || to || "Swarm"}</b> <span>${esc(e.text || e.type)}</span></li>`;
    })
    .join(""));
  // The two agents that spoke last.
  const spoke = items.find((e) => e.kind === "message");
  for (const el of document.querySelectorAll("[data-agent]"))
    el.classList.toggle("talking", Boolean(spoke) && [spoke.from, spoke.to].includes(el.dataset.agent));
  $("#full").hidden = !url || !capabilities.openLinks;
  detail();
  tickTimes(document);
}
function detail() {
  const n = selected && nodeOf(selected);
  $("#detail").hidden = !n;
  if (n)
    $("#detail").innerHTML = `<b>${esc(n.title)}</b> · ${esc(n.state.label)} ${n.model ? ` · ${esc(n.model)}` : ""}<p>${esc(n.work)}</p>${liveStep(n.live) ? `<p class="step">${esc(liveStep(n.live))}</p>` : ""}`;
}
$("#teams").onclick = (e) => {
  const button = e.target.closest("[data-agent]");
  if (!button) return;
  selected = selected === button.dataset.agent ? null : button.dataset.agent;
  render();
};
$("#full").onclick = () =>
  request("ui/open-link", { url }).catch(() => note(`Open ${url} in your browser.`));
$("#expand").onclick = async () => {
  const mode = context.displayMode === "fullscreen" ? "inline" : "fullscreen";
  try {
    context.displayMode = (await request("ui/request-display-mode", { mode })).mode;
    applyContext();
    if (run) render();
  } catch {
    /* The client kept the current size. */
  }
};

setInterval(() => !stopped && !finished() && !document.hidden && tickTimes(document), 1000);
let height = 0;
const observer = new ResizeObserver(() => {
  const next = Math.ceil(document.body.getBoundingClientRect().height);
  if (next === height || context.displayMode === "fullscreen") return;
  height = next;
  notify("ui/notifications/size-changed", { height });
});
request("ui/initialize", {
  protocolVersion: "2026-01-26",
  appInfo: { name: "building-blocks-panel", version: "1" },
  appCapabilities: { availableDisplayModes: ["inline", "fullscreen"] },
})
  .then((init) => {
    if (stopped) return;
    context = init.hostContext ?? {};
    capabilities = init.hostCapabilities ?? {};
    applyContext();
    if (!capabilities.serverResources) {
      note("This chat client can't update the panel.");
      stopped = true;
    }
    notify("ui/notifications/initialized");
    observer.observe(document.body);
  })
  .catch((e) => note(e.message));
