import { redactSecrets } from "../security.js";
import type { SwarmRecord } from "../types.js";
import type { Workspace } from "../tools/workspace.js";
import { declarations } from "./change-review.js";

/** Left out of the map. They hold generated or installed files. */
const GENERATED = new Set(["node_modules", "dist", "build", "out", "coverage", "target", "vendor", "__pycache__", "venv"]);
/** Most requests mention tests, so test files would otherwise crowd out the code they cover. */
const TEST = /(?:^|\/)(?:tests?|__tests__|spec)\/|[._-](?:test|spec)\.|(?:^|\/)test_/i;
const MAX_FILES = 5_000;
const MAX_READS = 400;
const MAX_BYTES = 256 * 1024;
const REUSE_MS = 1_000;

interface MapFile { file: string; path: Set<string>; words: Set<string>; code?: ReturnType<typeof declarations> }
interface Scan { at: number; files: MapFile[]; capped: boolean }
export interface ProjectMap {
  /** Folder to file names. A trailing "+N more" counts the ones left out. */
  files: Record<string, string[]>;
  /** Folders whose files didn't fit, with their file counts. */
  other_folders?: string[];
  /** The project has more files than one scan covers. */
  incomplete?: true;
  /** File to declarations, each with its line number. Most relevant files first. */
  code?: Record<string, string[]>;
}

/** Lowercase words, with camelCase and snake_case names split and plurals joined. */
export function terms(text: string): Set<string> {
  return new Set((text.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().match(/[a-z][a-z0-9]{2,}/g) ?? [])
    .map(word => word.length > 3 ? word.replace(/s$/, "") : word));
}

// Leads often plan at the same moment, so they share one scan.
const scans = new WeakMap<Workspace, Scan>();
function scan(ws: Workspace): Scan {
  const recent = scans.get(ws);
  if (recent && Date.now() - recent.at < REUSE_MS) return recent;
  const { files: paths, truncated } = ws.files(MAX_FILES, GENERATED);
  const result = { at: Date.now(), capped: truncated,
    files: paths.map((file): MapFile => ({ file, path: terms(file), words: new Set() })) };
  scans.set(ws, result);
  return result;
}

/** Read declarations from the first files in this order that hold code. */
function readCode(ws: Workspace, files: MapFile[]) {
  let reads = 0;
  for (const row of files) {
    if (!/\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|cs|rb|php|swift|scala|c|h|cc|cpp|hpp)$/i.test(row.file)) continue;
    if (++reads > MAX_READS) break;
    if (row.code) continue;
    row.code = [];
    try {
      const text = redactSecrets(ws.readForCheck(row.file, MAX_BYTES).text);
      row.code = declarations({ file: row.file, text });
      row.words = terms(row.code.map(d => d.name).join(" "));
    } catch { /* Binary, too large or just removed. Its name is still listed. */ }
  }
}

/** Files ordered by how many of the topic's rarer words they mention. Files without any come last. */
function rank(files: MapFile[], topic: string) {
  const wanted = [...terms(topic)].map(word => {
    const uses = files.filter(f => f.path.has(word) || f.words.has(word)).length;
    return { word, weight: uses ? Math.log(1 + files.length / uses) : 0 };
  }).filter(w => w.weight);
  return files.map(row => ({ row, score: wanted.reduce((sum, { word, weight }) =>
    sum + (row.path.has(word) ? 2 * weight : 0) + (row.words.has(word) ? weight : 0), 0) * (TEST.test(row.file) ? 0.2 : 1) }))
    .sort((a, b) => b.score - a.score);
}

const folder = (file: string) => file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : ".";

export function projectMap(ws: Workspace, topic: string, fileRoom: number, codeRoom = 0): ProjectMap {
  const found = scan(ws);
  let ranked = rank(found.files, topic);
  if (codeRoom) {
    // Paths decide which files are worth reading in a large project. Their names then refine the order.
    readCode(ws, ranked.map(r => r.row));
    ranked = rank(found.files, topic);
  }
  const folders = new Map<string, string[]>();
  for (const { row } of ranked) {
    const at = folder(row.file);
    if (!folders.has(at)) folders.set(at, []);
    folders.get(at)!.push(row.file.slice(at === "." ? 0 : at.length + 1));
  }
  const map: ProjectMap = { files: {} };
  if (found.capped) map.incomplete = true;
  let room = fileRoom;
  const others: string[] = [];
  // Ranked order puts relevant folders first, so a large project only names the others.
  for (const [at, names] of folders) {
    const shown: string[] = [];
    let used = JSON.stringify(at).length + 20;
    // One huge folder must not hide the rest.
    const share = Math.min(room, Math.max(400, fileRoom / 3));
    for (const name of names) {
      const cost = JSON.stringify(name).length + 1;
      if (used + cost > share) break;
      shown.push(name);
      used += cost;
    }
    if (!shown.length) { others.push(`${at} (${names.length})`); continue; }
    shown.sort();
    if (shown.length < names.length) shown.push(`+${names.length - shown.length} more`);
    map.files[at] = shown;
    room -= used;
  }
  if (others.length) {
    others.sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
    let used = 0;
    const shown = others.filter(name => (used += name.length + 3) <= 600);
    map.other_folders = shown.length < others.length ? [...shown, `+${others.length - shown.length} more`] : shown;
  }

  const code: Record<string, string[]> = {};
  room = codeRoom;
  for (const { row, score } of ranked) {
    if (!score || !row.code?.length) continue;
    const lines: string[] = [];
    let used = JSON.stringify(row.file).length + 4;
    for (const d of row.code) {
      const line = `${d.line}: ${d.code}`;
      const cost = JSON.stringify(line).length + 1;
      if (used + cost > Math.min(room, Math.max(400, codeRoom / 4))) break;
      lines.push(line);
      used += cost;
    }
    if (!lines.length) continue;
    code[row.file] = lines;
    room -= used;
  }
  if (Object.keys(code).length) map.code = code;
  return map;
}

/**
 * Needs a role that may read files. Planning models may not be the private ones,
 * so any private task hides the project from them.
 */
export const mayMap = (sw: SwarmRecord) => Object.values(sw.execution?.allow ?? {}).flat().some(tool => tool.startsWith("fs_")) &&
  (Boolean(sw.config.privacy?.default_private) || !Object.values(sw.tasks).some(t => t.spec.private));
