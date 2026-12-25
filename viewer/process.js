// The stages of a run and the work going on right now, for both pages.
// The data comes from src/viewer/process.ts.
const STATE = { waiting: "waiting", active: "in progress", done: "done", bad: "needs attention" };
/** "45 s" or "12 min", empty without a usable start time. */
export function elapsed(since, now = Date.now()) {
  const s = Math.round((now - Date.parse(since)) / 1000);
  return !(s >= 0) ? "" : s < 90 ? `${s} s` : `${Math.round(s / 60)} min`;
}
const counts = (s) => (s.total > 1 || s.id === "checks" || (s.total && s.id !== "plan" && s.id !== "deliver") ? `${s.done}/${s.total}` : "");
export function strip(process, esc, limit = 3) {
  if (!process) return "";
  const { stages, working } = process;
  const total = process.working_total ?? working.length;
  // Reviews and checks first: nothing else on the page moves while they run.
  const order = [...working].sort((a, b) => b.id.startsWith("review:") - a.id.startsWith("review:"));
  const shown = order.slice(0, limit);
  return `<ol class="stages" aria-label="Stages">${stages
    .map(
      (s) =>
        `<li class="is-${esc(s.state)}" title="${esc(`${s.label}: ${s.detail || STATE[s.state]}`)}"><i></i><b>${esc(s.label)}</b><span>${esc([counts(s), s.detail].filter(Boolean).join(" · "))}</span></li>`,
    )
    .join("")}</ol>${
    shown.length
      ? `<ul class="now" aria-label="Working now">${shown
          .map(
            (w) =>
              `<li><i></i><b>${esc(w.title)}</b><span>${esc(w.doing)}</span><small>${esc(w.model)}${w.since ? ` <time data-since="${esc(w.since)}">${esc(elapsed(w.since))}</time>` : ""}</small></li>`,
          )
          .join("")}${total > shown.length ? `<li class="more">and ${esc(total - shown.length)} more working</li>` : ""}</ul>`
      : ""
  }`;
}
/** Keeps the times current between updates. */
export function tickTimes(root) {
  for (const el of root.querySelectorAll("[data-since]")) el.textContent = elapsed(el.dataset.since);
}
export const PART = { waiting: "Waiting", reading: "Reading", checking: "Double-checking", done: "Done", failed: "No usable answer" };
export const partFiles = (p) => {
  const more = p.more ?? p.files.length - 1;
  return (p.files[0] ?? "") + (more > 0 ? ` and ${more} more` : "");
};
export const partResult = (p) =>
  p.status === "failed" ? "no usable answer" : p.findings ? [p.blocking && `${p.blocking} to fix`, p.findings - p.blocking && `${p.findings - p.blocking} minor`].filter(Boolean).join(", ") : "nothing found";
