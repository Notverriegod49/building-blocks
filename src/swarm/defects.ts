// The viewer runs this in the browser too, so it can only import types.
import type { Finding } from "./change-review.js";

const terms = (text: string) => new Set(text.toLowerCase().match(/[a-z_$][\w$]{3,}/g) ?? []);
/** Two reviewers often report one defect in different words. Different defects can share a line, so the claims must overlap too. */
export function sameDefect(a: Finding, b: Finding) {
  if (a.file !== b.file || a.line !== b.line) return false;
  const [x, y] = [terms(a.claim), terms(b.claim)], shared = [...x].filter(word => y.has(word)).length;
  return shared >= 3 && shared >= Math.min(x.size, y.size) / 2;
}
/** Each defect once, with the most serious report first. */
export function distinct(rows: Finding[]) {
  const rank = { blocker: 0, major: 1, minor: 2 }, kept: Finding[] = [];
  for (const f of [...rows].sort((a, b) => rank[a.severity] - rank[b.severity])) if (!kept.some(k => sameDefect(k, f))) kept.push(f);
  return kept;
}
