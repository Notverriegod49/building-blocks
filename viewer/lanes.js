// The Timeline: one row per agent, with its model calls and tool calls over time.
// `lanes` reads recorded facts only. `timelineView` draws them.
import { liveStep, loggedStep } from "./steps.js";

const KIND = { fs_write: "edit", run_command: "command" };
/** Kinds from the back to the front, with their labels for the legend. */
export const KINDS = [
  ["model", "Model call", "#4a5164"],
  ["read", "Read or search", "#338ced"],
  ["edit", "Edit", "#00a888"],
  ["command", "Command", "#e76624"],
  ["failed", "Failed", "#ff8590"],
];
const COLOR = Object.fromEntries(KINDS.map(([kind, , color]) => [kind, color]));

/** Rows in the graph's order, spans in milliseconds. A span without `to` is still going on. */
export function lanes(run, nodes, process) {
  const rows = nodes.map((n) => ({ id: n.id, title: n.title, color: n.color, tier: n.tier, spans: [] }));
  const byId = new Map(rows.map((row) => [row.id, row]));
  const stand = process?.nodes || {};
  const rowOf = (agent) => byId.get(agent) ?? byId.get(Object.hasOwn(stand, agent ?? "") ? stand[agent] : "");
  const key = (c) => `${c.trace_id}:${c.alias}:${c.attempt ?? 1}`;
  const add = (agent, span) => {
    if (Number.isFinite(span.from) && (span.to === undefined || Number.isFinite(span.to))) rowOf(agent)?.spans.push(span);
  };
  const started = new Map();
  let check, open = new Set();
  for (const e of run.events || []) {
    if (e.type === "model_call_started" && e.payload?.agent_id) {
      started.set(key(e.payload), e);
      open.add(key(e.payload));
    } else if (e.type === "swarm_recovered" || e.type === "autonomy_started") {
      // What was open when the server stopped never gets a result.
      open = new Set();
      check = undefined;
    } else if (e.type === "gate_check_started") check = { from: Date.parse(e.timestamp), names: e.payload?.gates ?? [] };
    else if (check && (e.type === "gate_checked" || e.type === "gate_check_stopped")) {
      // The results of all checks arrive together, so they share one span.
      const to = Date.parse(e.timestamp);
      if (!Number.isFinite(to)) continue;
      if (!check.span) add("review:checks", check.span = { from: check.from, to, kind: "command", failed: false });
      check.span.to = to;
      check.span.text = e.type === "gate_checked" ? `Checked ${check.names.join(", ") || e.payload?.gate_id}` : "Checks stopped";
      check.span.failed ||= e.payload?.passed === false;
    }
  }
  for (const c of run.call_logs || []) {
    const to = Date.parse(c.timestamp);
    add(c.agent_id, { from: Date.parse(started.get(key(c))?.timestamp) || to - (c.latency_ms || 0), to, kind: "model", text: c.model_used || c.alias, failed: Boolean(c.error) });
    open.delete(key(c));
  }
  const working = new Map((process?.working || []).filter((w) => w.agent_id).map((w) => [w.agent_id, w]));
  // Without a result, a call counts as open only while its agent is known to be working.
  for (const { timestamp, payload } of [...open].map((id) => started.get(id)))
    if (working.has(payload.agent_id)) add(payload.agent_id, { from: Date.parse(timestamp), kind: "model", text: working.get(payload.agent_id).model || payload.alias });
  for (const t of run.tool_log || []) {
    const to = Date.parse(t.timestamp);
    if (!t.detail?.given) add(t.agent_id, { from: to - (t.duration_ms || 0), to, kind: KIND[t.tool] ?? "read", text: loggedStep(t), failed: !t.ok });
  }
  const checking = (process?.working || []).find((w) => w.id === "review:checks" && !w.agent_id);
  if (checking) add(checking.id, { from: Date.parse(checking.since), kind: "command", text: checking.doing });
  for (const w of working.values())
    if (w.state === "tool") add(w.agent_id, { from: Date.parse(w.since), kind: KIND[w.tool] ?? "read", text: liveStep(w) });
  const all = rows.flatMap((row) => row.spans);
  return {
    rows,
    start: all.reduce((min, s) => Math.min(min, s.from), Infinity),
    end: all.reduce((max, s) => Math.max(max, s.to ?? s.from), -Infinity),
    open: Boolean(process?.working?.length),
    steps: atOnce(rows),
  };
}
/** How many agents were in a model call, as [time, count] at every change. */
function atOnce(rows) {
  const edges = [];
  for (const { spans } of rows)
    for (const s of spans) if (s.kind === "model") edges.push([s.from, 1], ...(s.to === undefined ? [] : [[s.to, -1]]));
  edges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const steps = [];
  let count = 0;
  for (const [time, change] of edges) {
    count += change;
    if (steps.at(-1)?.[0] === time) steps.at(-1)[1] = count;
    else steps.push([time, count]);
  }
  return steps;
}
const span = (ms) => (ms < 1000 ? `${Math.round(ms)} ms` : ms < 90000 ? `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)} s` : `${Math.round(ms / 60000)} min`);

const ROW = 24, TOP = 96, CHART = 44;
/** Draws on a canvas, because a big swarm has thousands of marks that all move while it runs. */
export function timelineView(root, { select }) {
  root.innerHTML = `<div class="lanebar"><b id="atonce"></b><span class="legend">${KINDS.map(([, label, color]) => `<span><i style="background:${color}"></i>${label}</span>`).join("")}</span>
<span class="grow"></span><button id="onlyopen" aria-pressed="false" title="Hide agents that aren't working right now">Working only</button><span role="group" aria-label="Time range">${[["0", "All"], ["300000", "5 min"], ["60000", "1 min"]].map(([ms, label]) => `<button data-range="${ms}" aria-pressed="${ms === "0"}">${label}</button>`).join("")}</span></div>
<div class="lanescroll" tabindex="0"><canvas role="img"></canvas><div class="spacer"></div></div><div class="lanetip" hidden></div>`;
  const $ = (s) => root.querySelector(s);
  const canvas = $("canvas"), scroll = $(".lanescroll"), tip = $(".lanetip"), g = canvas.getContext("2d");
  const still = matchMedia("(prefers-reduced-motion: reduce)");
  let data, rows = [], only = false, range = 0, frame, last = 0, frozen, chosen, hits = [], now = 0, from = 0, gutter = 0, width = 0;
  const live = () => data?.open && frozen === undefined;
  const x = (time) => gutter + ((time - from) / (now - from)) * (width - gutter - 12);
  function draw() {
    if (!data || !root.clientWidth) return;
    const ratio = devicePixelRatio || 1, height = scroll.clientHeight;
    width = scroll.clientWidth;
    gutter = Math.min(200, width * 0.32);
    if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
      canvas.style.width = width + "px";
      canvas.style.height = height + "px";
      // The spacer gives the scroll height and starts where the canvas does.
      $(".spacer").style.marginTop = -height + "px";
    }
    g.setTransform(ratio, 0, 0, ratio, 0, 0);
    g.clearRect(0, 0, width, height);
    g.textBaseline = "middle";
    g.font = '12px "Segoe UI", sans-serif';
    hits = [];
    if (!Number.isFinite(data.start)) {
      g.fillStyle = "#949cae";
      g.fillText("No model calls or tool calls are recorded for this run.", 20, 40);
      return;
    }
    now = Math.max(frozen ?? (data.open ? Date.now() : data.end), data.start + 100);
    from = range ? Math.max(data.start, now - range) : data.start;
    // Rows, only the ones in sight.
    const first = Math.floor(scroll.scrollTop / ROW);
    for (let i = first; i < rows.length; i++) {
      const row = rows[i], y = TOP + i * ROW - scroll.scrollTop;
      if (y > height) break;
      if (row.id === chosen) {
        g.fillStyle = "#ffffff10";
        g.fillRect(0, y, width, ROW);
      }
      g.save();
      g.beginPath();
      g.rect(0, y, gutter - 8, ROW);
      g.clip();
      g.fillStyle = row.color;
      g.fillRect(12 + row.tier * 8, y + 8, 3, ROW - 16);
      g.fillStyle = row.spans.length ? "#d9ddea" : "#7d8698";
      g.fillText(row.title, 21 + row.tier * 8, y + ROW / 2);
      g.restore();
      g.fillStyle = "#23262e";
      g.fillRect(gutter, y + ROW - 1, width - gutter, 1);
      for (const s of row.spans) {
        const end = s.to ?? now;
        if (end < from) continue;
        const a = Math.max(gutter, x(s.from)), w = Math.max(s.kind === "model" ? 3 : 2, x(end) - a), model = s.kind === "model";
        g.fillStyle = s.failed ? COLOR.failed : COLOR[s.kind];
        g.beginPath();
        g.roundRect(a, y + (model ? 5 : 8), w, ROW - (model ? 10 : 16), Math.min(model ? 4 : 2, w / 2));
        g.fill();
        if (s.to === undefined && model) {
          g.fillStyle = "#60e5ae";
          g.fillRect(a + w - 2, y + 4, 3, ROW - 8);
        }
        hits.push({ row, s, a: a - 3, b: a + w + 3, y, end });
      }
    }
    // The header covers rows that scroll under it.
    g.fillStyle = "#101217";
    g.fillRect(0, 0, width, TOP - 4);
    const peak = Math.max(1, ...data.steps.map(([, n]) => n)), base = 14 + CHART;
    g.strokeStyle = "#2b2f38";
    g.beginPath();
    g.moveTo(gutter, base + 0.5);
    g.lineTo(width - 12, base + 0.5);
    g.stroke();
    g.beginPath();
    g.moveTo(gutter, base);
    let level = 0;
    for (const [time, n] of data.steps) {
      const at = Math.max(gutter, x(time));
      if (time >= from) g.lineTo(at, base - (level / peak) * CHART);
      level = n;
      g.lineTo(at, base - (level / peak) * CHART);
    }
    g.lineTo(x(now), base - (level / peak) * CHART);
    g.lineTo(x(now), base);
    g.fillStyle = "#338ced40";
    g.fill();
    g.fillStyle = "#949cae";
    g.fillText("Agents at once", 12, 14 + CHART / 2 - 8);
    g.fillText(`peak ${peak}`, 12, 14 + CHART / 2 + 8);
    const unit = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600, 7200, 21600, 86400].find((s) => ((now - from) / 1000 / s) * 74 < width - gutter) ?? 86400;
    for (let s = Math.ceil((from - data.start) / 1000 / unit) * unit; data.start + s * 1000 <= now; s += unit) {
      const at = x(data.start + s * 1000);
      if (at < width - 40) g.fillText(s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}` : `${Math.floor(s / 3600)}h${String(Math.floor(s / 60) % 60).padStart(2, "0")}`, at, base + 16);
      g.fillStyle = "#ffffff0a";
      g.fillRect(at, TOP - 4, 1, height);
      g.fillStyle = "#949cae";
    }
  }
  function loop(time) {
    frame = undefined;
    if (!root.clientWidth || document.hidden) return;
    if (time - last >= (still.matches ? 1000 : 50)) {
      last = time;
      draw();
    }
    if (live()) frame = requestAnimationFrame(loop);
  }
  const wake = () => {
    draw();
    if (live()) frame ??= requestAnimationFrame(loop);
  };
  function layout() {
    rows = only ? data.rows.filter((row) => row.spans.some((s) => s.to === undefined)) : data.rows;
    $(".spacer").style.height = TOP + rows.length * ROW + "px";
  }
  root.onclick = (e) => {
    if (e.target.id === "onlyopen") {
      only = !only;
      e.target.setAttribute("aria-pressed", only);
      layout();
      return wake();
    }
    const button = e.target.closest("[data-range]");
    if (!button) return;
    range = Number(button.dataset.range);
    for (const b of root.querySelectorAll("[data-range]")) b.setAttribute("aria-pressed", b === button);
    wake();
  };
  scroll.onscroll = () => {
    tip.hidden = true;
    draw();
  };
  const rowAt = (e) => {
    const y = e.clientY - canvas.getBoundingClientRect().top;
    return y < TOP ? undefined : rows[Math.floor((y - TOP + scroll.scrollTop) / ROW)];
  };
  canvas.onclick = (e) => {
    const row = rowAt(e);
    if (row) select(row.id);
  };
  canvas.onmousemove = (e) => {
    const row = rowAt(e), box = canvas.getBoundingClientRect(), px = e.clientX - box.left;
    // The last hit is drawn on top.
    const hit = hits.findLast((h) => h.row === row && px >= h.a && px <= h.b);
    canvas.style.cursor = row ? "pointer" : "";
    tip.hidden = !hit;
    if (!hit) return;
    tip.replaceChildren(...[["b", hit.row.title], ["div", hit.s.text], ["small", `${span(hit.end - hit.s.from)}${hit.s.failed ? " · failed" : hit.s.to === undefined ? " · still going" : ""}`]].map(([tag, text]) => Object.assign(document.createElement(tag), { textContent: text })));
    tip.style.left = Math.max(4, Math.min(px + 14, width - tip.offsetWidth - 8)) + "px";
    tip.style.top = Math.min(e.clientY - root.getBoundingClientRect().top + 14, root.clientHeight - tip.offsetHeight - 6) + "px";
  };
  canvas.onmouseleave = () => { tip.hidden = true; };
  new ResizeObserver(wake).observe(scroll);
  document.addEventListener("visibilitychange", wake);
  return {
    update(next) {
      data = next;
      layout();
      const busy = data.steps.at(-1)?.[1] ?? 0, peak = Math.max(0, ...data.steps.map(([, n]) => n));
      $("#atonce").textContent = data.open ? `${busy} in a model call now` : "Finished or not running";
      canvas.setAttribute("aria-label", `Timeline of ${data.rows.length} agents. ${busy} in a model call now, at most ${peak} at once. The Work view lists the same agents as text.`);
      wake();
    },
    pause(on) {
      frozen = on ? Date.now() : undefined;
      wake();
    },
    choose(id) {
      chosen = id;
      draw();
    },
    wake,
  };
}
