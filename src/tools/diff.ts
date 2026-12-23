import { redactSecrets } from "../security.js";

/** Enough for a reviewer to read about 400 changed lines, roughly 4,000 tokens. */
export const MAX_DIFF_CHARS = 16_000;
const CONTEXT = 3;
/** Room for the note about a cut. */
const NOTE = 60;
/** Above this many line pairs, the changed middle is shown as one removed and one added block. */
const MAX_PAIRS = 1_000_000;

export interface FileChange { path: string; before: string | null; after: string | null }

type Line = [mark: " " | "-" | "+", text: string];

function compare(a: string[], b: string[]): Line[] {
  let start = 0, end = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const x = a.slice(start, a.length - end), y = b.slice(start, b.length - end);
  const out: Line[] = a.slice(0, start).map((t) => [" ", t]);
  if (x.length * y.length > MAX_PAIRS) {
    for (const t of x) out.push(["-", t]);
    for (const t of y) out.push(["+", t]);
  } else {
    // common[i][j] is the length of the longest common part of x from i and y from j.
    const width = y.length + 1, common = new Uint32Array((x.length + 1) * width);
    for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) {
      common[i * width + j] = x[i] === y[j] ? common[(i + 1) * width + j + 1] + 1 : Math.max(common[(i + 1) * width + j], common[i * width + j + 1]);
    }
    for (let i = 0, j = 0; i < x.length || j < y.length;) {
      if (i < x.length && j < y.length && x[i] === y[j]) { out.push([" ", x[i]]); i++; j++; }
      else if (i < x.length && (j === y.length || common[(i + 1) * width + j] >= common[i * width + j + 1])) out.push(["-", x[i++]]);
      else out.push(["+", y[j++]]);
    }
  }
  return out.concat(a.slice(a.length - end).map((t): Line => [" ", t]));
}

const split = (text: string | null) => {
  if (!text) return [];
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
};

/** One file as a unified diff. Empty when nothing a reader can see changed. */
function fileDiff({ path, before, after }: FileChange): string {
  // Redact before comparing, because line marks can hide a secret from the patterns.
  const lines = compare(split(before && redactSecrets(before)), split(after && redactSecrets(after)));
  // How far each line is from the next change below it. The loop keeps the distance from the last one above.
  const below = new Uint32Array(lines.length + 1).fill(CONTEXT + 1);
  for (let i = lines.length - 1; i >= 0; i--) below[i] = lines[i][0] === " " ? Math.min(below[i + 1] + 1, CONTEXT + 1) : 0;
  if (!below.includes(0)) return "";
  const out = [`--- ${before === null ? "(new file)" : path}`, `+++ ${after === null ? "(deleted)" : path}`];
  let oldLine = 1, newLine = 1, shown = false, above = CONTEXT + 1;
  for (const [i, [mark, text]] of lines.entries()) {
    above = mark === " " ? above + 1 : 0;
    const near = below[i] <= CONTEXT || above <= CONTEXT;
    if (near) {
      if (!shown) out.push(`@@ -${oldLine} +${newLine} @@`);
      out.push(mark + text);
    }
    shown = near;
    if (mark !== "+") oldLine++;
    if (mark !== "-") newLine++;
  }
  return out.join("\n");
}

/** Every change in one text of at most `max` characters. The largest files are cut first, so each file stays visible. */
export function showChanges(changes: FileChange[], max = MAX_DIFF_CHARS): string {
  const parts = changes.map(fileDiff).filter(Boolean);
  let room = max;
  const cut = new Map<string, string>();
  for (const [i, part] of [...parts].sort((a, b) => a.length - b.length).entries()) {
    // One character of each share is the line break between files.
    const share = Math.floor(room / (parts.length - i)) - 1;
    const kept = Math.max(0, share - NOTE);
    const text = part.length <= share ? part : `${part.slice(0, kept)}\n(cut, ${part.length - kept} more characters in this file)`.slice(0, Math.max(0, share));
    room -= text.length + 1;
    cut.set(part, text);
  }
  return parts.map((part) => cut.get(part)).filter(Boolean).join("\n");
}
