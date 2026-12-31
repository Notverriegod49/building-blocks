import { replayCheckpoint } from "../src/swarm/checkpoint-replay.ts";
import { processView } from "../src/viewer/process.ts";
import { applyPatch } from "../src/viewer/delta.ts";
import { xl, advance } from "./xl.js";
import { overview, stepLine } from "./overview.js";
import { morph, morphList } from "./morph.js";
import { flights } from "./flights.js";
import { lanes, timelineView } from "./lanes.js";
import { liveStep, loggedStep } from "./steps.js";
import {
  createElement,
  Blocks,
  Workflow,
  Box,
  Palette,
  Layers,
  PenTool,
  Shirt,
  PersonStanding,
  Grid2X2,
  Sun,
  Bot,
  FolderOpen,
  Pause,
  Play,
  Minus,
  Plus,
  Maximize,
  RotateCcw,
  Activity,
  X,
  ArrowRight,
  PanelRight,
  Search,
  ChevronDown,
  Cpu,
  Network,
  Users,
  Check,
  FileJson,
  Gauge,
  Mail,
  ClipboardCheck,
  ShieldCheck,
  ShieldAlert,
  Info,
} from "lucide";
import { siOpenai, siClaude, siGooglegemini } from "simple-icons";
import { graph as draw } from "./graph";
import { PART, partFiles, partResult, showStrip, tickTimes } from "./process.js";
import { demo, messages } from "./demo";
import { derive, lifecycle } from "./observability.js";
import { runView, evidenceLine } from "./render.js";
// The server sends this along. A checkpoint file or demo doesn't have it.
// A file can't say whether its server still runs, so half an hour without a change counts as stopped.
const STALE = 30 * 60 * 1000;
const graph = (run) =>
  draw(run, run?.process ?? (run?.blackboard && processView({ ...run, not_running: run !== demo && run !== xl && !(Date.now() - Date.parse(run.updated_at) <= STALE) })));
const icon = (i, size = 17) =>
  createElement(i, { width: size, height: size, "stroke-width": 1.8 })
    .outerHTML;
const $ = (s) => document.querySelector(s);
const esc = (s) =>
  String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
const button = (id, i, title, label = "") =>
  `<button id="${id}" title="${title}" aria-label="${title}">${icon(i)}${label}</button>`;
document.body.innerHTML = `
<header><strong>${icon(Blocks, 26)} Building Blocks</strong><span class="divider"></span><button id="run"><span></span><small></small>${icon(ChevronDown, 14)}</button>
<div class="grow"></div>${button("pause", Pause, "Pause updates")}${button("open", FolderOpen, "Open checkpoint", "<span>Open run</span>")}${button("panel", PanelRight, "Toggle activity")}
</header>
<div id="process"></div>
<div id="menu" hidden><button id="xl">Kira · XL production</button><button id="sample">${icon(Workflow)} Kira · Character design</button><button id="file">${icon(FileJson)} Open checkpoint…</button></div>
<input hidden type="file" accept=".json" id="input">
<main><section><nav><button id="work">Work</button><button id="map">Graph</button><button id="time">Timeline</button><button id="obs">Run</button></nav><div id="board"><div id="summary"></div><div class="teams"></div></div>
<div id="runview"></div>
<div id="lanes"></div>
<div id="canvas"><div id="world"><svg id="links" width="1" height="1"></svg><div id="cards"></div><svg id="flights" width="1" height="1"></svg></div></div>
<button id="stats" title="Find agents and providers"></button><div id="finder" hidden><label>${icon(Search)}<input id="find" placeholder="Find agent, team or provider"></label><div id="results"></div></div>
<div id="tools">${button("minus", Minus, "Zoom out")}<button id="percent" title="Actual size"></button>${button("plus", Plus, "Zoom in")}<span class="divider"></span>${button("fit", Maximize, "Fit graph")}${button("reset", RotateCcw, "Reset layout")}</div>
<div id="hint">Drag to pan · Scroll to zoom</div>
</section><aside><div class="heading">${icon(Activity, 19)}<b>Activity</b><span class="grow"></span><small id="state"></small>${button("close", X, "Close activity")}</div>
<div id="detail"></div>
<div id="filters" role="group" aria-label="Filter activity"></div>
<label>${icon(Search, 16)}<input id="search" placeholder="Search activity" aria-label="Search activity"></label>
<div id="feed"></div></aside></main><div id="notice" hidden></div>`;
const canvas = $("#canvas"),
  world = $("#world");
let data,
  run,
  handle,
  lastText,
  paused = false,
  selected,
  current,
  scale = 1,
  x = 0,
  y = 0,
  drag,
  index = 0,
  manual = false,
  version = 0,
  picked = false;
// Set by the MCP server when it serves this page for its own swarms.
const live = document.body.hasAttribute("data-live") && {
  swarms: [],
  chosen: null,
  shown: null,
  version: null,
  following: true,
  connected: false,
  busy: false,
};
const byId = (id) => data.nodes.find((n) => n.id === id);
const color = (id) => byId(id)?.color || "#adbacd";
const name = (id) => esc(byId(id)?.title || id);
const icons = {
  art: Palette,
  mesh: Box,
  look: Layers,
  concept: PenTool,
  costume: Shirt,
  body: PersonStanding,
  cloth: Layers,
  tex: Grid2X2,
  shader: Sun,
};
function provider(n) {
  if (!n.model) return "";
  const [logo, tint] =
    {
      openai: [siOpenai, "#eee"],
      anthropic: [siClaude, "#ff966c"],
      google: [siGooglegemini, "#86aaff"],
    }[n.provider] || [];
  return `<span class="model" title="${esc(n.provider)} · ${esc(n.model)}">${logo ? `<svg viewBox="0 0 24 24" fill="${tint}"><path d="${logo.path}"/></svg>` : icon(Cpu, 15)}<span>${esc(n.model)}</span></span>`;
}
function status(n) {
  const s = n.state || lifecycle(n.status);
  return `<span class="status ${s.tone}">${s.tone === "done" ? icon(Check, 13) : "<i></i>"}${esc(s.label)}</span>`;
}
const W = 266,
  H = 136;
function showBoard(on) {
  picked = true;
  document.body.classList.remove("obsview", "timeview");
  document.body.classList.toggle("overview", on);
  if (!on && !manual) fit();
}
const runIcons = { Activity, Cpu, Gauge, Mail, ClipboardCheck, ShieldCheck, ShieldAlert, Info };
function renderRun() {
  if (data?.obs)
    morph($("#runview"), runView(data.obs, { esc, icon, icons: runIcons }));
}
function showRun() {
  picked = true;
  document.body.classList.remove("overview", "timeview");
  document.body.classList.add("obsview");
  renderRun();
}
const timeline = timelineView($("#lanes"), { select });
function renderTime() {
  if (data && document.body.classList.contains("timeview")) timeline.update(lanes(run, data.nodes, data.process));
}
function showTime() {
  picked = true;
  document.body.classList.remove("overview", "obsview");
  document.body.classList.add("timeview");
  renderTime();
}
$("#work").onclick = () => showBoard(true);
$("#map").onclick = () => showBoard(false);
$("#obs").onclick = showRun;
$("#time").onclick = showTime;
$("#board").onclick = (e) => {
  const jump = e.target.closest("[data-jump]");
  const row = e.target.closest("[data-agent]");
  if (jump) {
    const lead = data.nodes[jump.dataset.jump];
    showBoard(false);
    center(data.nodes.filter((n) => (lead.tier === 3 ? n.tier === 3 : n.teamId === lead.teamId)));
  } else if (row) select(data.nodes[row.dataset.agent].id);
};
function drawBoard() {
  const { summary, teams } = overview(data, esc, provider, status, icon, Workflow, Network);
  morph($("#summary"), summary);
  morphList($("#board .teams"), teams);
}
function cards() {
  showStrip($("#process"), data.process);
  drawBoard();
  morphList($("#cards"), [
    ...data.nodes
      .map(
        (n, i) => [n.id, `<button class="node is-${n.state.tone}${n.live || (n.tier === 3 && n.state.tone === "review") ? " busy" : ""}" data-i="${i}" style="--c:${n.color};left:${n.x}px;top:${n.y}px" title="${esc(n.title)} · ${esc(n.work)}">
 ${n.tier ? '<i class="port left"></i>' : ""}
 <div class="title"><span class="avatar">${icon(n.tier === 0 ? Workflow : n.tier === 3 ? ClipboardCheck : (run === demo && icons[n.id]) || (n.tier === 1 ? Users : Bot), 20)}</span><b>${name(n.id)}</b></div>
 <div class="workline">${stepLine(n, esc)}${esc(n.work)}</div><div class="meta">${provider(n)}${status(n)}</div>
 ${n.tier < 2 ? '<i class="port right"></i>' : ""}</button>`],
      ),
    ...[Network, Users, Bot, ClipboardCheck]
      .slice(0, Math.max(...data.nodes.map((n) => n.tier)) > 2 ? 4 : 3)
      .map(
        (ico, i) =>
          ["tier:" + i, `<div class="tier" style="left:${data.nodes.find((n) => n.tier === i)?.x ?? i * 398}px">${icon(ico, 16)}${["Orchestrator", "Team leads", "Specialists", "Reviews and checks"][i]} <span>${data.nodes.filter((n) => n.tier === i).length}</span></div>`],
      ),
  ]);
  morph($("#stats"), `${icon(Network)} ${data.nodes.filter((n) => n.tier < 3).length} agents <em>·</em> ${Object.keys(run.teams).length} teams <em>·</em> ${new Set(data.nodes.map((n) => n.provider).filter(Boolean)).size} providers${data.obs?.usage.calls ? ` <em>·</em> ${data.obs.usage.calls} recorded calls` : ""} ${icon(ChevronDown, 14)}`);
}
/** The line between two cards. */
function wire(a, b) {
  const forward = a.x <= b.x,
    same = a.x === b.x;
  const ax = a.x + (forward ? W : 0),
    bx = b.x + (forward && !same ? 0 : W),
    ay = a.y + H / 2,
    by = b.y + H / 2;
  const bend = Math.max(54, Math.abs(ax - bx) * 0.54) * (forward ? 1 : -1);
  return { d: `M${ax} ${ay} C${ax + bend} ${ay},${bx + (same ? bend : -bend)} ${by},${bx} ${by}`, bx, by, direction: forward && !same ? 1 : -1 };
}
const flying = flights($("#flights"));
function fly() {
  const nodes = new Map(data.nodes.map((n) => [n.id, n]));
  const graphShown = !document.hidden && !paused && !["overview", "obsview", "timeview"].some((c) => document.body.classList.contains(c));
  flying.show(data.events, (from, to) => nodes.has(from) && nodes.has(to) && wire(nodes.get(from), nodes.get(to)).d, graphShown);
}

function listing() {
  const q = $("#find").value.toLowerCase();
  $("#results").innerHTML =
    data.nodes
      .map((n, i) =>
        [n.title, n.work, n.team, n.provider, n.model, n.id, n.role]
          .join(" ")
          .toLowerCase()
          .includes(q)
          ? `<button data-index="${i}"><b style="color:${n.color}">${name(n.id)}</b><span>${esc(n.tier === 3 ? "Reviews and checks" : n.team || "Orchestrator")}${n.model ? ` · ${esc(n.provider)} / ${esc(n.model)}` : ""}</span></button>`
          : "",
      )
      .join("") || "<p>No matching agents</p>";
}
$("#stats").onclick = () => {
  $("#finder").hidden = !$("#finder").hidden;
  listing();
  $("#find").focus();
};
$("#find").oninput = listing;
function center(nodes) {
  if (!nodes.length) return;
  const minX = Math.min(...nodes.map((n) => n.x)),
    maxX = Math.max(...nodes.map((n) => n.x)) + W;
  const minY = Math.min(...nodes.map((n) => n.y)),
    maxY = Math.max(...nodes.map((n) => n.y)) + H;
  scale = Math.min(
    1,
    (canvas.clientWidth - 36) / (maxX - minX),
    (canvas.clientHeight - 100) / (maxY - minY),
  );
  x = (canvas.clientWidth - (minX + maxX) * scale) / 2;
  y = (canvas.clientHeight - (minY + maxY) * scale) / 2;
  manual = true;
  transform();
}
$("#results").onclick = (e) => {
  const btn = e.target.closest("button");
  if (!btn) return;
  const n = data.nodes[btn.dataset.index];
  showBoard(false);
  $("#finder").hidden = true;
  select(n.id);
  const team = data.nodes.filter((a) => a.tier === 3 || n.tier === 3 ? a.tier === n.tier : a.team === n.team);
  center(team.length <= 6 && innerWidth > 800 ? team : [n]);
  if (innerWidth <= 800) document.body.classList.remove("show");
};
function links() {
  const paths = [...data.edges];
  if (
    current &&
    !paths.some(
      (p) =>
        [p.from, p.to].includes(current.from) &&
        [p.from, p.to].includes(current.to),
    )
  )
    paths.push(current);
  const nodes = new Map(data.nodes.map((n) => [n.id, n]));
  morph($("#links"), `<svg overflow="visible">` + paths
    .map((p) => {
      let a = nodes.get(p.from),
        b = nodes.get(p.to);
      if (!a || !b || a === b) return "";
      const hot =
        current &&
        [a.id, b.id].includes(current.from) &&
        [a.id, b.id].includes(current.to);
      if (hot && a.id !== current.from) [a, b] = [b, a];
      const { d, bx, by, direction } = wire(a, b);
      const c = p.color || a.color;
      const arrow = hot
        ? `<path d="M${bx - direction * 20} ${by - 5} l${direction * 10} 5 l${-direction * 10} 5Z" fill="${c}"/>`
        : "";
      return `${arrow}<path d="${d}" fill="none" stroke="${c}" stroke-width="${hot ? 3 : 2}" opacity="${hot ? 1 : 0.64}"/>${hot && !paused ? `<circle r="5" fill="white" style="filter:drop-shadow(0 0 5px ${c})"><animateMotion dur="1.6s" repeatCount="indefinite" path="${d}"/></circle>` : ""}`;
    })
    .join("") + "</svg>");
  document.querySelectorAll(".node").forEach((el, i) => {
    const id = data.nodes[i].id;
    el.classList.toggle("chosen", selected === id);
    el.classList.toggle(
      "sending",
      !!current && [current.from, current.to].includes(id),
    );
  });
}
function transform() {
  world.style.transform = `translate(${x}px,${y}px) scale(${scale})`;
  // Small cards show less, in larger type.
  world.classList.toggle("far", scale < 0.5);
  world.style.setProperty("--dot", Math.min(4, 1 / scale));
  canvas.style.backgroundPosition = x + "px " + y + "px";
  canvas.style.backgroundSize = 24 * scale + "px " + 24 * scale + "px";
  $("#percent").textContent = Math.round(scale * 100) + "%";
}
function fit() {
  const xs = data.nodes.map((n) => n.x),
    ys = data.nodes.map((n) => n.y);
  const left = Math.min(...xs),
    top = Math.min(-54, ...ys),
    w = Math.max(796, ...xs) + W - left,
    h = Math.max(...ys) + H - top;
  const cw = canvas.clientWidth,
    ch = canvas.clientHeight;
  scale = Math.min(1.28, (cw - 64) / w, Math.max(80, ch - 154) / h);
  x = (cw - w * scale) / 2 - left * scale;
  y = (ch - h * scale) / 2 - top * scale;
  manual = false;
  transform();
}
function zoom(f, cx = canvas.clientWidth / 2, cy = canvas.clientHeight / 2) {
  const next = Math.max(0.04, Math.min(2.5, scale * f));
  x = cx - ((cx - x) * next) / scale;
  y = cy - ((cy - y) * next) / scale;
  scale = next;
  manual = true;
  transform();
}
function details() {
  const n = byId(selected);
  const calls = data.obs?.byAgent[selected];
  morph($("#detail"), n
    ? n.tier === 3 ? reviewInfo(n) : `<div class="info"><button id="clear" title="Clear selection">${icon(X)}</button><b style="color:${n.color}">${name(n.id)}</b><p>${esc(n.team || "Swarm")} · ${esc(n.provider)} / ${esc(n.model)}</p>${esc(n.detail)}${liveStep(n.live) ? `<p class="now-step">${stepLine(n, esc)}</p>` : ""}${n.jobs.map((t) => `<p>${esc(lifecycle(t.status).label)} · ${esc(t.spec.objective)}</p>`).join("")}<p class="ev">${calls ? `${calls.calls} recorded model call${calls.calls === 1 ? "" : "s"} · ${calls.total_tokens} tokens · ${calls.errors} error${calls.errors === 1 ? "" : "s"}` : "No recorded model calls"}${data.obs?.simulated ? " · simulated demo" : ""}</p>${steps(n)}</div>`
    : "");
  tickTimes($("#detail"));
}
$("#detail").onclick = (e) => e.target.closest("#clear") && select(null);
/** The newest tool calls of an agent. */
function steps(n) {
  const mine = (run.tool_log || []).filter((t) => t.agent_id === n.id && !t.detail?.given);
  return !mine.length ? "" : `<p class="subhead">${mine.length} step${mine.length === 1 ? "" : "s"}</p><ol class="steps">${mine.slice(-12).reverse()
    .map((t) => `<li class="${t.ok ? "" : "fix"}"><span>${esc(loggedStep(t))}${t.ok ? "" : " · failed"}</span><small>${esc(t.duration_ms >= 1000 ? `${(t.duration_ms / 1000).toFixed(1)} s` : `${t.duration_ms ?? "?"} ms`)}</small></li>`)
    .join("")}</ol>`;
}
/** What a reviewer has read, and what it found. */
function reviewInfo(n) {
  const order = ["reading", "checking", "failed", "waiting", "done"];
  const rows = [...n.parts].sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status) || b.findings - a.findings);
  return `<div class="info"><button id="clear" title="Clear selection">${icon(X)}</button><b style="color:${n.color}">${esc(n.title)}</b><p>${n.model ? `${esc(n.provider)} / ${esc(n.model)}` : "Run by the server"}</p>${esc(n.work)}${n.findings
    .slice(0, 20)
    .map((f) => `<p><b class="${f.severity === "minor" ? "" : "fix"}">${esc(f.severity)}</b> ${esc(f.file)}:${esc(f.line)} · ${esc(f.claim)}</p>`)
    .join("")}${n.findings.length > 20 ? `<p>and ${n.findings.length - 20} more findings</p>` : ""}${rows
    .map((p) => `<p class="ev" title="${esc(p.files.join("\n"))}">${esc(partFiles(p))} · ${esc(p.status === "done" ? partResult(p) : PART[p.status] ?? p.status)}</p>`)
    .join("")}</div>`;
}
let filter = "all";
// Thousands of rows would make every update slow. The rest is one click away.
const PAGE = 150;
let most = PAGE,
  shownEvents = new Map();
const KINDS = [
  ["all", "All"],
  ["message", "Messages"],
  ["task", "Tasks"],
  ["review", "Reviews"],
  ["tool", "Steps"],
  ["call", "Calls"],
  ["gate", "Gates"],
  ["system", "System"],
];
function renderFilters() {
  const counts = {};
  for (const e of data.events) counts[e.kind] = (counts[e.kind] || 0) + 1;
  morph($("#filters"), KINDS.map(
    ([k, label]) =>
      `<button data-kind="${k}" class="${filter === k ? "on" : ""}" aria-pressed="${filter === k}">${label}${k === "all" ? ` <b>${data.events.length}</b>` : counts[k] ? ` <b>${counts[k]}</b>` : ""}</button>`,
  ).join(""));
}
$("#filters").onclick = (e) => {
  const b = e.target.closest("[data-kind]");
  if (!b) return;
  filter = b.dataset.kind;
  most = PAGE;
  renderFilters();
  feed();
};
function route(e) {
  const from = e.from
      ? `<span style="color:${color(e.from)}">${name(e.from)}</span>`
      : "",
    to = e.to ? `<span style="color:${color(e.to)}">${name(e.to)}</span>` : "";
  if (from && to) return from + icon(ArrowRight, 14) + to;
  return from || to || '<span class="sysroute">Swarm</span>';
}
function feed() {
  const query = $("#search").value.toLowerCase();
  const matching = data.events.filter((e) =>
        (filter === "all" || e.kind === filter) &&
        (!selected || e.from === selected || e.to === selected) &&
        (!query ||
          [e.text, e.type, byId(e.from)?.title, byId(e.to)?.title, e.to, JSON.stringify(e.evidence ?? "")]
            .join(" ")
            .toLowerCase()
            .includes(query)));
  shownEvents = new Map();
  const rows = matching.slice(0, most).map((e) => {
        const t = Date.parse(e.time);
        // The same event keeps its element while newer ones push it down.
        // Parsing HTML changes these characters, and the key has to come back the same.
        let key = `${e.type}|${e.time}|${e.from}|${e.to}|${e.text}`.replace(/\r\n?|\0/g, "\n");
        while (shownEvents.has(key)) key += "+";
        shownEvents.set(key, e);
        return [key, `<button class="event ${e === current ? "hot" : ""}" data-event="${esc(key)}" style="--c:${color(e.from)}"><div class="time">${Number.isNaN(t) ? "no timestamp" : new Date(t).toLocaleTimeString("en-GB")} <span>${esc(e.type)}</span></div><div class="route">${route(e)}</div><div class="message">${esc(e.text)}</div>${evidenceLine(e, esc)}</button>`];
      });
  if (!rows.length) rows.push(["none", "<p>No matching activity</p>"]);
  if (matching.length > most) rows.push(["more", `<button id="more">Show older activity (${matching.length - most})</button>`]);
  morphList($("#feed"), rows);
}
function select(id) {
  selected = id;
  current = id
    ? data.events.find((e) => [e.from, e.to].includes(id))
    : data.events[0];
  timeline.choose(id);
  details();
  feed();
  links();
  if (id && innerWidth <= 800) document.body.classList.add("show");
  document.body.classList.remove("hide");
}
$("#feed").onclick = (e) => {
  if (e.target.closest("#more")) {
    most += PAGE * 4;
    return feed();
  }
  const picked = shownEvents.get(e.target.closest(".event")?.dataset.event);
  if (!picked) return;
  current = picked;
  if (!paused) setPaused(true);
  showBoard(false);
  if (scale < 0.6 || manual)
    center([byId(current.from), byId(current.to)].filter(Boolean));
  feed();
  links();
  if (innerWidth <= 800) document.body.classList.remove("show");
};
$("#search").oninput = feed;
canvas.onwheel = (e) => {
  e.preventDefault();
  zoom(
    Math.exp(-e.deltaY * 0.0012),
    e.clientX,
    e.clientY - canvas.getBoundingClientRect().top,
  );
};
canvas.onpointerdown = (e) => {
  const el = e.target.closest(".node"),
    n = el && data.nodes[el.dataset.i];
  drag = {
    el,
    n,
    x: e.clientX,
    y: e.clientY,
    left: n ? n.x : x,
    top: n ? n.y : y,
  };
  canvas.setPointerCapture(e.pointerId);
};
canvas.onpointermove = (e) => {
  if (!drag) return;
  const dx = e.clientX - drag.x,
    dy = e.clientY - drag.y;
  if (!drag.moved && Math.hypot(dx, dy) < 4) return;
  drag.moved = manual = true;
  if (drag.n) {
    drag.n.placed = true;
    drag.n.x = drag.left + dx / scale;
    drag.n.y = drag.top + dy / scale;
    drag.el.style.left = drag.n.x + "px";
    drag.el.style.top = drag.n.y + "px";
    links();
  } else {
    x = drag.left + dx;
    y = drag.top + dy;
    transform();
  }
};
function drop() {
  // Dragging moved the card itself. Drawing it there lets a reset move it back.
  const moved = drag?.moved && drag.n;
  drag = null;
  if (moved) {
    cards();
    links(); // Marks the chosen card again.
  }
  if (live) sync();
}
canvas.onpointerup = () => {
  if (drag && !drag.moved) select(drag.n?.id);
  drop();
};
canvas.onpointercancel = drop;
$("#cards").onclick = (e) => {
  if (e.detail === 0)
    select(data.nodes[e.target.closest(".node").dataset.i].id);
};
$("#plus").onclick = () => zoom(1.2);
$("#minus").onclick = () => zoom(1 / 1.2);
$("#percent").onclick = () => zoom(1 / scale);
$("#fit").onclick = fit;
$("#reset").onclick = () => load(run);
$("#panel").onclick = $("#close").onclick = () =>
  document.body.classList.toggle(innerWidth <= 800 ? "show" : "hide");
new ResizeObserver(() => {
  if (!manual) fit();
}).observe(canvas);
function setPaused(value) {
  paused = value;
  $("#pause").innerHTML = icon(value ? Play : Pause);
  $("#pause").title = value ? "Resume updates" : "Pause updates";
  $("#pause").setAttribute("aria-label", $("#pause").title);
  $("#state").textContent = value
    ? "Paused"
    : run === demo || run === xl
      ? "Simulating"
      : handle
        ? "Following"
        : live?.following
          ? liveState()
          : "Snapshot";
  document.body.classList.toggle("paused", paused);
  timeline.pause(value);
  links();
}
$("#pause").onclick = () => {
  setPaused(!paused);
  if (live) sync();
};
function showBoardOnLoad(parsed) {
  if (["obsview", "timeview"].some((c) => document.body.classList.contains(c)) || picked) return;
  document.body.classList.toggle("overview", parsed.nodes.length > 14);
}
function load(next, update = false) {
  const parsed = graph(next);
  if (update) {
    for (const n of parsed.nodes) {
      // Other nodes move over when an agent joins.
      const old = byId(n.id);
      if (old?.placed) {
        n.x = old.x;
        n.y = old.y;
        n.placed = true;
      }
    }
  } else {
    picked = false;
    selected = null;
    most = PAGE;
    flying.reset();
    $("#search").value = "";
  }
  // A swarm that grows moves to the Work view, unless the reader picked one.
  showBoardOnLoad(parsed);
  if (!update) $("#board").scrollTop = 0;
  run = next;
  data = parsed;
  data.obs = derive(next, { simulated: next === demo || next === xl });
  if (!update) filter = "all";
  renderFilters();
  if (document.body.classList.contains("obsview")) renderRun();
  if (!byId(selected)) selected = null;
  $("#run span").textContent = run.swarm_id;
  document.title = run.request && live ? `${run.phase === "DELIVER" ? "Done" : run.phase === "TERMINATED" ? "Stopped" : `${data.process?.working.length ?? 0} working`} · ${String(run.request).slice(0, 60)}` : "Building Blocks · Swarm viewer";
  $("#run small").textContent = run === demo || run === xl ? "Demo" : run.phase;
  const hidden = document.body.classList.contains("hide"),
    shown = document.body.classList.contains("show");
  cards();
  select(selected);
  if (paused || !update) setPaused(false);
  document.body.classList.toggle("hide", hidden);
  document.body.classList.toggle("show", shown);
  renderTime();
  fly();
  tickTimes(document);
  if (!$("#finder").hidden) listing();
  if (!update || !manual) fit();
}
function refreshObs(simulated) {
  data.obs = derive(run, { simulated });
  renderFilters();
  if (document.body.classList.contains("obsview")) renderRun();
}
function tick() {
  if (run === xl) {
    advance();
    const next = graph(run);
    data.events = next.events;
    data.nodes.forEach((n, i) => {
      n.status = next.nodes[i].status;
      n.state = next.nodes[i].state;
    });
    if (
      !selected ||
      [data.events[0].from, data.events[0].to].includes(selected)
    )
      current = data.events[0];
    cards();
    links();
    details();
    feed();
    refreshObs(true);
    fly();
    return;
  }
  const [from, to, body] = messages[index++ % messages.length];
  demo.blackboard.messages.unshift({
    from,
    to,
    body,
    timestamp: new Date().toISOString(),
  });
  demo.blackboard.messages.length = Math.min(
    50,
    demo.blackboard.messages.length,
  );
  data.events = graph(demo).events;
  if (!selected || [from, to].includes(selected)) current = data.events[0];
  feed();
  links();
  refreshObs(true);
  fly();
}
function sample() {
  version++;
  handle = null;
  load(demo);
}
for (; index < 9; index++) {
  const [from, to, body] = messages[index];
  demo.blackboard.messages.push({
    from,
    to,
    body,
    timestamp: new Date(Date.now() - (9 - index) * 6000).toISOString(),
  });
}
function large() {
  version++;
  handle = null;
  load(xl);
}
if (!live) large();
function warn(msg) {
  $("#notice").textContent = msg;
  $("#notice").hidden = false;
  clearTimeout(warn.timer);
  warn.timer = setTimeout(() => ($("#notice").hidden = true), 5000);
}
async function openFile(file, h) {
  const text = await file.text();
  const next = replayCheckpoint(text);
  // Only the server may send this. From a file it could say anything.
  delete next?.process;
  graph(next);
  version++;
  handle = h;
  lastText = text;
  if (live) {
    live.shown = null;
    live.following = false;
    liveMenu();
  }
  load(next);
}
$("#input").onchange = async (e) => {
  try {
    await openFile(e.target.files[0]);
  } catch (err) {
    warn(err.message);
  }
  e.target.value = "";
};
$("#open").onclick = $("#file").onclick = async () => {
  if (!window.showOpenFilePicker) return $("#input").click();
  try {
    const [h] = await showOpenFilePicker({
      types: [
        {
          description: "Checkpoint",
          accept: { "application/json": [".json"] },
        },
      ],
    });
    await openFile(await h.getFile(), h);
  } catch (err) {
    if (err.name === "SecurityError") $("#input").click();
    else if (err.name !== "AbortError") warn(err.message);
  }
};
$("#sample").onclick = sample;
$("#xl").onclick = large;
function liveState() {
  if (!live.connected) return "Disconnected";
  return live.shown ? "Live" : "Waiting";
}
function showLiveState() {
  if (!paused && live.following) $("#state").textContent = liveState();
}
function liveMenu() {
  $("#menu").innerHTML =
    live.swarms
      .map(
        (s, i) =>
          `<button data-swarm="${i}" class="${s.id === live.shown ? "on" : ""}">${icon(Network)}<span>${esc(s.title)}</span><small>${esc(s.phase)}</small></button>`,
      )
      .reverse()
      .join("") || "<p>No swarms yet</p>";
}
// Shows the newest swarm unless the reader picked one or opened a file.
async function sync() {
  if (live.busy || paused || drag || !live.following || document.hidden) return;
  const next =
    live.swarms.find((s) => s.id === live.chosen) || live.swarms.at(-1);
  if (!next) return;
  // The record can be newer than the list that announced it.
  if (next.id === live.shown && next.version <= live.version) return;
  live.busy = true;
  const v = version;
  let ok = false;
  try {
    const same = live.shown === next.id;
    // Only what changed, while the page still holds the version it names.
    const res = await fetch("run?id=" + encodeURIComponent(next.id) + (same ? "&since=" + live.version : ""));
    if (!res.ok) throw Error("This swarm is no longer available.");
    const body = await res.json();
    if (v === version && !paused && !drag) {
      live.shown = next.id;
      live.version = body.version;
      load(body.patch ? applyPatch(run, body.patch) : body.run, same);
      liveMenu();
      ok = true;
    }
  } catch (err) {
    if (live.connected) warn(err.message);
  } finally {
    live.busy = false;
  }
  // Also covers a swarm picked while this one was loading.
  if (ok || v !== version) sync();
}
if (live) {
  load({
    swarm_id: "Waiting for a swarm",
    request: "A swarm appears here when the MCP server starts one.",
    phase: "",
    teams: {},
    blackboard: {},
    process: { stages: [], reviewers: [], parts: [], findings: [], working: [], nodes: {} },
  });
  $("#menu").onclick = (e) => {
    const item = e.target.closest("[data-swarm]");
    if (!item) return;
    live.chosen = live.swarms[item.dataset.swarm].id;
    live.shown = live.version = handle = null;
    live.following = true;
    version++;
    setPaused(false);
    sync();
  };
  const source = new EventSource("events");
  source.onmessage = (e) => {
    live.connected = true;
    live.swarms = JSON.parse(e.data);
    liveMenu();
    showLiveState();
    sync();
  };
  source.onerror = () => {
    live.connected = false;
    showLiveState();
  };
  document.addEventListener("visibilitychange", sync);
}
document.onclick = (e) => {
  $("#menu").hidden = e.target.closest("#run") ? !$("#menu").hidden : true;
  if (!e.target.closest("#finder,#stats")) $("#finder").hidden = true;
};
document.onkeydown = (e) => {
  if (e.key === "Escape") {
    $("#menu").hidden = $("#finder").hidden = true;
    select(null);
  }
};
setInterval(() => !paused && !document.hidden && tickTimes(document), 1000);
let busy = false;
setInterval(async () => {
  if (paused || busy || drag || !handle) return;
  busy = true;
  const v = version;
  try {
    const text = await (await handle.getFile()).text();
    if (v === version && !paused && !drag && text !== lastText) {
      const next = replayCheckpoint(text);
      delete next?.process;
      load(next, true);
      lastText = text;
    }
    if (v === version && !paused) $("#state").textContent = "Following";
  } catch (err) {
    if (v === version) {
      $("#state").textContent = "Retrying";
      warn(err.message);
    }
  } finally {
    busy = false;
  }
}, 1500);
setInterval(() => {
  if ((run === demo || run === xl) && !paused && !drag) tick();
}, 6000);
