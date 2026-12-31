// The stages of a run and the work going on right now, for both pages.
// The data comes from src/viewer/process.ts.
import { sync } from "./morph.js";
import { liveStep } from "./steps.js";
const STATE = { waiting: "waiting", active: "in progress", done: "done", bad: "needs attention" };
/** "45 s" or "12 min", empty without a usable start time. */
export function elapsed(since, now = Date.now()) {
  const s = Math.round((now - Date.parse(since)) / 1000);
  return !(s >= 0) ? "" : s < 90 ? `${s} s` : `${Math.round(s / 60)} min`;
}
const counts = (s) => (s.total > 1 || s.id === "checks" || (s.total && s.id !== "plan" && s.id !== "deliver") ? `${s.done}/${s.total}` : "");
/** The same run after it was stopped from outside, which its own record may not say. */
export function asStopped(process) {
  // As in process.ts: problems that were found stay visible, and all else that isn't finished waits.
  const settle = (item, bad) => (item.state === "active" ? { ...item, state: bad ? "bad" : item.total > 0 && item.done >= item.total ? "done" : "waiting" } : item);
  return { ...process, working: [], working_total: 0, reviewers: process.reviewers.map((r) => ({ ...settle(r, r.blocking > 0), working: 0 })),
    parts: process.parts.map((p) => (p.status === "reading" || p.status === "checking" ? { ...p, status: "waiting" } : p)),
    stages: process.stages.map((s) => (s.id === "deliver" ? { ...s, state: "bad", detail: "Stopped" } : settle(s, s.id === "plan" || /\b(stuck|to fix|failed)\b/.test(s.detail ?? "")))) };
}
/** The strip as [tag, attributes, ...children]. Text stays text: nothing here becomes HTML. */
export function strip(process, limit = 3) {
  if (!process?.stages.length) return [];
  const { stages, working } = process;
  const total = process.working_total ?? working.length;
  // Reviews and checks first: nothing else on the page moves while they run.
  const order = [...working].sort((a, b) => b.id.startsWith("review:") - a.id.startsWith("review:"));
  const shown = order.slice(0, limit);
  const list = ["ol", { class: "stages", "aria-label": "Stages" }, ...stages.map((s) =>
    ["li", { class: `is-${s.state}`, title: `${s.label}: ${s.detail || STATE[s.state]}` },
      ["i", {}], ["b", {}, s.label], ["span", {}, [counts(s), s.detail].filter(Boolean).join(" · ")]])];
  if (!shown.length) return [list];
  return [list, ["ul", { class: "now", "aria-label": "Working now" },
    ...shown.map((w) => ["li", {}, ["i", {}], ["b", {}, w.title], ...(liveStep(w) ? [["em", {}, liveStep(w)]] : []), ["span", {}, w.doing],
      ["small", {}, w.model ?? "", " ", ...(w.since ? [["time", { "data-since": w.since }, elapsed(w.since)]] : [])]]),
    ...(total > shown.length ? [["li", { class: "more" }, `and ${total - shown.length} more working`]] : [])]];
}
export function showStrip(root, process, limit) {
  const make = (part) => {
    if (!Array.isArray(part)) return String(part);
    const [tag, attributes, ...children] = part;
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(attributes)) el.setAttribute(key, value);
    el.append(...children.map(make));
    return el;
  };
  // In place, so that the pulsing dots don't start over with every update.
  const next = document.createDocumentFragment();
  next.append(...strip(process, limit).map(make));
  sync(root, next);
}
/** Keeps the times current between updates. */
export function tickTimes(root) {
  for (const el of root.querySelectorAll("[data-since]")) {
    const text = elapsed(el.dataset.since);
    if (el.textContent !== text) el.textContent = text;
  }
}
export const PART = { waiting: "Waiting", reading: "Reading", checking: "Double-checking", done: "Done", failed: "No usable answer" };
export const partFiles = (p) => {
  const more = p.more ?? p.files.length - 1;
  return (p.files[0] ?? "") + (more > 0 ? ` and ${more} more` : "");
};
export const partResult = (p) =>
  p.status === "failed" ? "no usable answer" : p.findings ? [p.blocking && `${p.blocking} to fix`, p.findings - p.blocking && `${p.findings - p.blocking} minor`].filter(Boolean).join(", ") : "nothing found";
