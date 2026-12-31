// Shows on the graph who just told whom what: a dot travels along the line for
// each new message, assignment, result and review.
const SVG = "http://www.w3.org/2000/svg";
const MOST = 24;
const COLORS = { message: "#ffffff", task: "#60e5ae", review: "#c9b6ff" };
const idOf = (e) => `${e.type}|${e.time}|${e.from}|${e.to}|${e.text}`;
export function flights(layer) {
  let seen;
  const still = matchMedia("(prefers-reduced-motion: reduce)");
  return {
    /** Forget a run, so that opening another one doesn't replay its past. */
    reset() {
      seen = undefined;
      layer.replaceChildren();
    },
    /** `path` gives the line between two agents, or nothing if either isn't drawn. */
    show(events, path, visible) {
      const all = events.filter((e) => COLORS[e.kind] && e.from && e.to && e.from !== e.to);
      const fresh = seen && visible && !still.matches ? all.filter((e) => !seen.has(idOf(e))) : [];
      seen = new Set(all.map(idOf));
      const lines = new Set();
      for (const e of fresh) {
        const key = e.from + "|" + e.to, d = !lines.has(key) && layer.childElementCount < MOST && path(e.from, e.to);
        if (!d) continue;
        lines.add(key);
        const dot = document.createElementNS(SVG, "circle"), move = document.createElementNS(SVG, "animateMotion");
        dot.setAttribute("r", e.kind === "message" ? 5 : 4);
        dot.setAttribute("fill", COLORS[e.kind]);
        for (const [name, value] of Object.entries({ dur: "1.1s", path: d, begin: "indefinite", fill: "freeze" })) move.setAttribute(name, value);
        dot.append(move);
        layer.append(dot);
        move.beginElement();
        setTimeout(() => dot.remove(), 1150);
      }
    },
  };
}
