/**
 * Sends a page only what changed in a record since the version it has.
 * The page bundles applyPatch, so this file has no imports.
 */
export type Patch = { "=": unknown } | { "+": Record<string, Patch> };

/** Parts that are compared item by item. Everything else is sent whole when it changes. */
const SPLIT = new Set(["", "tasks", "teams", "artifacts", "events", "call_logs", "tool_log", "updates", "process",
  "blackboard", "blackboard.messages", "blackboard.decisions", "blackboard.issues"]);

interface Leaf { version: number; json: string }
/** `whole` is the version since which items were only added or changed, never removed. */
interface Branch { version: number; whole: number; list: boolean; items: Map<string, Part> }
type Part = Leaf | Branch;

export class DeltaRecord {
  private root?: Part;
  private version = -1;

  /** Compares the record with the last one. Versions must grow. */
  update(version: number, record: unknown): void {
    this.root = build(this.root, record, "", version);
    this.version = version;
  }

  get current(): number { return this.version; }

  /** The whole record as JSON. */
  full(): string { return this.root ? whole(this.root) : "null"; }

  /** What changed after `since`, as JSON of a Patch. */
  since(since: number): string { return (this.root && changes(this.root, since)) ?? '{"+":{}}'; }
}

function build(before: Part | undefined, value: unknown, path: string, version: number): Part {
  if (!SPLIT.has(path) || !value || typeof value !== "object") {
    const json = JSON.stringify(value) ?? "null";
    return before && "json" in before && before.json === json ? before : { version, json };
  }
  const list = Array.isArray(value);
  const old = before && "items" in before && before.list === list ? before : undefined;
  const branch: Branch = { version: old?.version ?? version, whole: old?.whole ?? version, list, items: new Map() };
  for (const [key, item] of Object.entries(value)) {
    // JSON leaves these out, and assigning to __proto__ would change the page's object instead.
    if ((item === undefined && !list) || key === "__proto__") continue;
    const part = build(old?.items.get(key), item, path ? `${path}.${key}` : key, version);
    branch.items.set(key, part);
    if (part.version > branch.version) branch.version = part.version;
  }
  if (old) for (const key of old.items.keys()) if (!branch.items.has(key)) { branch.version = branch.whole = version; break; }
  return branch;
}

function whole(part: Part): string {
  if ("json" in part) return part.json;
  const items: string[] = [];
  for (const [key, item] of part.items) items.push(part.list ? whole(item) : `${JSON.stringify(key)}:${whole(item)}`);
  return part.list ? `[${items.join()}]` : `{${items.join()}}`;
}

function changes(part: Part, since: number): string | undefined {
  if (part.version <= since) return undefined;
  if ("json" in part || part.whole > since) return `{"=":${whole(part)}}`;
  const items: string[] = [];
  for (const [key, item] of part.items) {
    const change = changes(item, since);
    if (change) items.push(`${JSON.stringify(key)}:${change}`);
  }
  return `{"+":{${items.join()}}}`;
}

/** Changes `target` in place where it can, and returns the new value. */
export function applyPatch(target: any, patch: Patch): any {
  if ("=" in patch) return patch["="];
  for (const [key, change] of Object.entries(patch["+"])) {
    if (key !== "__proto__") target[key] = applyPatch(target[key], change);
  }
  return target;
}
