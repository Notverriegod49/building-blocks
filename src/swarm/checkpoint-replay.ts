// Shared by the server and the offline viewer. Only the server supplies SHA-256.
export const MAX_RATIO = 4;
type Tree = Record<string, any>;
export type Change = [string[]] | [string[], unknown];
const reserved = new Set(["__proto__", "constructor", "prototype"]);

function apply(root: Tree, change: Change): void {
  const invalid = new Error("Invalid checkpoint journal patch");
  if (!Array.isArray(change) || ![1, 2].includes(change.length)) throw invalid;
  const keys = change[0];
  if (!Array.isArray(keys) || !keys.length) throw invalid;
  let node = root;
  for (const [i, key] of keys.entries()) {
    if (typeof key !== "string" || reserved.has(key) || !node || typeof node !== "object") throw invalid;
    if (Array.isArray(node) && (!/^(0|[1-9]\d*)$/.test(key) || Number(key) > node.length)) throw invalid;
    if (i < keys.length - 1) {
      if (!Object.hasOwn(node, key)) throw invalid;
      node = (node as Tree)[key];
    } else if (change.length === 2) (node as Tree)[key] = change[1];
    else {
      if (Array.isArray(node) || !Object.hasOwn(node, key)) throw invalid;
      delete node[key];
    }
  }
}

export function replayCheckpoint(text: string, hash?: (input: string) => string): unknown {
  const first = text.indexOf("\n");
  if (first < 0) return JSON.parse(text);
  let state: Tree;
  try {
    state = JSON.parse(text.slice(0, first));
  } catch {
    return JSON.parse(text); // Legacy pretty-printed snapshot.
  }
  const base = text.slice(0, first);
  // UTF-8 takes at most three bytes per UTF-16 code unit. Avoid copying
  // either substring just to measure it when the bound is already clear.
  if (3 * (text.length - first - 1) > MAX_RATIO * first) {
    const encoder = new TextEncoder();
    if (encoder.encode(text.slice(first + 1)).length > MAX_RATIO * encoder.encode(base).length) {
      throw new Error("Oversized checkpoint journal");
    }
  }
  let digest = hash?.(base);
  let sequence = 0;
  for (let start = first + 1; start < text.length;) {
    const end = text.indexOf("\n", start);
    if (end < 0) break; // Incomplete append, including a partial UTF-8 character.
    const checksum = text.slice(start, start + 64);
    const body = text.slice(start + 64, end);
    if (!/^[a-f0-9]{64}$/.test(checksum) || (hash && hash(digest + body) !== checksum)) {
      throw new Error(`Corrupt checkpoint journal checksum at record ${sequence + 1}`);
    }
    const record = JSON.parse(body);
    if (!Array.isArray(record) || record.length !== 2 || record[0] !== ++sequence || !Array.isArray(record[1])) {
      throw new Error("Invalid checkpoint journal sequence");
    }
    for (const change of record[1]) apply(state, change);
    digest = checksum;
    start = end + 1;
  }
  return state;
}
