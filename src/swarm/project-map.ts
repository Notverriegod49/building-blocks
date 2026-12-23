import { posix } from "node:path";
import { setImmediate } from "node:timers/promises";
import { brief } from "../prompts/assembler.js";
import { redactSource } from "../security.js";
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
/** Shared by every lead that uses the same scan. */
const SCAN_READS = 1_000;
const SCAN_BYTES = 32 * 1024 * 1024;
/** Files scoring below this share of the best match only take up room. */
const RELEVANT = 0.25;
const REUSE_MS = 1_000;

interface MapFile { file: string; path: Set<string>; words: Set<string>; code?: ReturnType<typeof declarations>; imports?: string[] }
interface Scan { at: number; files: MapFile[]; capped: boolean; reads: number; bytes: number; package?: string }
/** Paths that teams own. Topics in the same lists match no file and change nothing. */
export interface MapFocus { mine: string[]; others: string[] }
export interface ProjectMap {
  /** Folder to file names. A trailing "+N more" counts the ones left out. */
  files: Record<string, string[]>;
  /** Folders whose files didn't fit or belong to another team, with their file counts. */
  other_folders?: string[];
  /** The project has more files than one scan covers. */
  incomplete?: true;
  /** File to declarations, each with its line number. Most relevant files first. */
  code?: Record<string, string[]>;
  /** What the root package.json says about the module type, scripts and dependencies. */
  package?: string;
}

/** Lowercase words, with camelCase and snake_case names split and plurals joined. */
export function terms(text: string): Set<string> {
  return new Set((text.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().match(/[a-z][a-z0-9]{2,}/g) ?? [])
    .map(word => word.length > 3 ? word.replace(/s$/, "") : word));
}

const stem = (file: string) => file.replace(/\.[a-z]+$/i, "");

/** What a file imports from the project, as paths without extensions. Some may not exist. */
function importedPaths(file: string, text: string): string[] {
  const dir = posix.dirname(file);
  if (/\.py$/i.test(file)) {
    return [...text.matchAll(/^[ \t]*(?:from|import)[ \t]+(\.*)([\w.]+)/gm)].slice(0, 100).map(([, dots, name]) =>
      posix.join(dots ? posix.join(dir, "../".repeat(dots.length - 1)) : ".", name.replaceAll(".", "/")));
  }
  return [...text.matchAll(/(?:\bfrom|\bimport|\brequire)[ \t]*\(?[ \t]*["'](\.{1,2}\/[^"'\n]{1,300})["']/g)].slice(0, 100)
    .map(([, target]) => stem(posix.join(dir, target)));
}

/** Whether a list of owned paths covers a file. */
function owned(paths: string[], file: string) {
  return paths.some(path => {
    const at = path.trim().replace(/^\.\//, "").replace(/\/(?:\*{1,2})?$/, "");
    return at !== "" && (file === at || file.startsWith(at + "/"));
  });
}

// Leads often plan at the same moment, so they share one scan.
const scans = new WeakMap<Workspace, Scan>();
function scan(ws: Workspace): Scan {
  const recent = scans.get(ws);
  if (recent && Date.now() - recent.at < REUSE_MS) return recent;
  const { files: paths, truncated } = ws.files(MAX_FILES, GENERATED);
  const result: Scan = { at: Date.now(), capped: truncated, reads: SCAN_READS, bytes: SCAN_BYTES,
    files: paths.map((file): MapFile => ({ file, path: terms(file), words: new Set() })) };
  scans.set(ws, result);
  return result;
}

/**
 * Read declarations from the first files in this order that hold code. Stops
 * while anything else uses the workspace, because files may be half-written.
 */
async function readCode(ws: Workspace, found: Scan, files: MapFile[]) {
  let reads = 0;
  for (const row of files) {
    if (!/\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|cs|rb|php|swift|scala|c|h|cc|cpp|hpp)$/i.test(row.file)) continue;
    if (++reads > MAX_READS) break;
    if (row.code) continue;
    if (reads % 25 === 0) await setImmediate(); // Let the server answer other calls.
    if (ws.busy || found.reads <= 0 || found.bytes < MAX_BYTES) break;
    found.reads--;
    row.code = [];
    try {
      const source = ws.readForMap(row.file, MAX_BYTES);
      found.bytes -= source.bytes;
      row.imports = importedPaths(row.file, source.text);
      const text = redactSource(source.text);
      row.code = declarations({ file: row.file, text });
      row.words = terms(row.code.map(d => d.name).join(" "));
    } catch { /* Binary, too large or just removed. Its name is still listed. */ }
  }
}

/** Tells a lead which framework and test runner to plan for. */
function packageFacts(ws: Workspace, found: Scan): string | undefined {
  if (found.package === undefined && !ws.busy) {
    try {
      const { type = "commonjs", scripts = {}, dependencies = {}, devDependencies = {} } = JSON.parse(ws.readForMap("package.json", MAX_BYTES).text);
      const names = Object.keys({ ...dependencies, ...devDependencies });
      found.package = brief([`type ${type}`, ...["test", "build", "lint"].flatMap(s => scripts[s] ? [`${s}: ${scripts[s]}`] : []),
        "packages: " + (names.join(", ") || "none")].join("; "), 500);
    } catch { found.package = ""; }
  }
  return found.package || undefined;
}

/** The topic's words that some file uses. Rarer words weigh more. */
function weigh(files: MapFile[], topic: string, names: boolean) {
  return new Map([...terms(topic)].flatMap(word => {
    const uses = files.filter(f => f.path.has(word) || (names && f.words.has(word))).length;
    return uses ? [[word, Math.log(1 + files.length / uses)] as const] : [];
  }));
}

/**
 * Files ordered by how many of the topic's rarer words they mention. Files without any come last.
 * A planner who may not see code gets an order that depends on paths alone.
 */
function rank(files: MapFile[], topic: string, names: boolean, focus?: MapFocus) {
  const wanted = weigh(files, topic, names);
  const ranked = files.map(row => ({ row, score: [...wanted].reduce((sum, [word, weight]) =>
    sum + (row.path.has(word) ? 2 * weight : 0) + (names && row.words.has(word) ? weight : 0), 0) * (TEST.test(row.file) ? 0.2 : 1) }));
  const best = Math.max(1, ...ranked.map(r => r.score));
  // A path written out in full counts, even when its words are too short or common, as in src/db.js.
  const spelled = new Set(topic.split(/[^\w./-]/));
  for (const { row, ...r } of ranked.splice(0)) {
    const named = ["", "./"].some(start => ["", "."].some(end => spelled.has(start + row.file + end)));
    ranked.push({ row, score: named ? Math.max(r.score, best * 1.1) : r.score });
  }
  if (focus) {
    // A team's own files come first, then what they import. Files of another team rarely matter to its plan.
    const mine = new Set(ranked.filter(r => owned(focus.mine, r.row.file)));
    // Imports come from file contents, and other leads may have read those.
    const imports = new Set(names ? [...mine].flatMap(r => r.row.imports ?? []) : []);
    for (const r of ranked) {
      const path = stem(r.row.file);
      if (mine.has(r)) r.score += best;
      else if (imports.has(path) || (path.endsWith("/index") && imports.has(path.slice(0, -6)))) r.score = Math.max(r.score, best);
      else if (owned(focus.others, r.row.file)) r.score *= 0.2;
    }
  }
  return { wanted, ranked: ranked.sort((a, b) => b.score - a.score) };
}

const folder = (file: string) => file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : ".";

export async function projectMap(ws: Workspace, topic: string, fileRoom: number, codeRoom = 0, focus?: MapFocus): Promise<ProjectMap> {
  const found = scan(ws);
  let { wanted, ranked } = rank(found.files, topic, false, focus);
  if (codeRoom) {
    // Paths decide which files are worth reading in a large project. Their names then refine the order.
    await readCode(ws, found, ranked.map(r => r.row));
    ({ wanted, ranked } = rank(found.files, topic, true, focus));
  }
  const folders = new Map<string, string[]>();
  for (const { row } of ranked) {
    const at = folder(row.file);
    if (!folders.has(at)) folders.set(at, []);
    folders.get(at)!.push(row.file.slice(at === "." ? 0 : at.length + 1));
  }
  const listed: Array<[string, string[]]> = [];
  let room = fileRoom;
  const others: string[] = [];
  // Ranked order puts relevant folders first, so a large project only names the others.
  for (const [at, names] of folders) {
    if (focus && names.every(name => {
      const file = at === "." ? name : `${at}/${name}`;
      return owned(focus.others, file) && !owned(focus.mine, file);
    })) { others.push(`${at} (${names.length})`); continue; }
    const shown: string[] = [];
    let used = JSON.stringify(at).length + 20;
    // One huge folder must not hide the rest.
    const share = Math.min(room, Math.max(400, fileRoom / 3));
    for (const name of names) {
      const cost = JSON.stringify(name).length + 1;
      if (used + cost > share) continue;
      shown.push(name);
      used += cost;
    }
    if (!shown.length) { others.push(`${at} (${names.length})`); continue; }
    shown.sort();
    if (shown.length < names.length) shown.push(`+${names.length - shown.length} more`);
    listed.push([at, shown]);
    room -= used;
  }
  // Built from entries, so a folder named __proto__ is listed like any other.
  const map: ProjectMap = { files: Object.fromEntries(listed) };
  if (found.capped) map.incomplete = true;
  if (others.length) {
    others.sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
    let used = 20; // Brackets and the last "+N more".
    const shown = others.filter(name => {
      const cost = JSON.stringify(name).length + 1;
      return used + cost <= 600 && (used += cost);
    });
    map.other_folders = shown.length < others.length ? [...shown, `+${others.length - shown.length} more`] : shown;
  }

  const code: Array<[string, string[]]> = [];
  room = codeRoom;
  const enough = (ranked[0]?.score ?? 0) * RELEVANT;
  for (const { row, score } of codeRoom ? ranked : []) {
    if (!score || score < enough) break;
    if (!row.code?.length) continue;
    const shown: typeof row.code = [];
    let used = JSON.stringify(row.file).length + 4;
    // In a large file, declarations that match the topic must not be cut off by the ones above them.
    const matches = (name: string) => [...terms(name)].reduce((sum, word) => sum + (wanted.get(word) ?? 0), 0);
    for (const { d } of row.code.map(d => ({ d, score: matches(d.name) })).sort((a, b) => b.score - a.score)) {
      const cost = JSON.stringify(`${d.line}: ${d.code}`).length + 1;
      if (used + cost > Math.min(room, Math.max(400, codeRoom / 4))) continue;
      shown.push(d);
      used += cost;
    }
    if (!shown.length) continue;
    code.push([row.file, shown.sort((a, b) => a.line - b.line).map(d => `${d.line}: ${d.code}`)]);
    room -= used;
  }
  if (code.length) map.code = Object.fromEntries(code);
  if (codeRoom && found.files.some(f => f.file === "package.json")) map.package = packageFacts(ws, found);
  return map;
}

const LISTS = new Set(["fs_list", "fs_read", "fs_search"]);
/** Grants that show file names. Writing or running commands alone doesn't. */
export const seesFiles = (tools: readonly string[] = []) => tools.some(tool => LISTS.has(tool));
/** Grants that show what files contain. */
export const seesCode = (tools: readonly string[] = []) => tools.includes("fs_read") || tools.includes("fs_search");

/**
 * Needs a role that may see file names. Planning models may not be the private ones,
 * so any private task hides the project from them.
 */
export const mayMap = (sw: SwarmRecord) => Object.values(sw.execution?.allow ?? {}).some(seesFiles) &&
  (Boolean(sw.config.privacy?.default_private) || !Object.values(sw.tasks).some(t => t.spec.private));
