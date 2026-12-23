import { redactData, redactSecrets } from "../security.js";
import type { JSONSchema, RoleProfile, SwarmRecord, TaskRecord, ToolDef, ToolLimit } from "../types.js";
import type { FileChange } from "./diff.js";
import { page, sha256, type ExecutionRuntime, type Workspace } from "./workspace.js";

const schema = (properties: Record<string, unknown>, required: string[] = []): JSONSchema =>
  ({ type: "object", properties, required, additionalProperties: false });
const text = (description: string) => ({ type: "string", description });
const count = (description: string) => ({ type: "integer", description });

/** Tools that touch a workspace. A swarm grants these by role. */
export const WORKSPACE_TOOLS: Record<string, ToolDef> = {
  fs_list: { name: "fs_list", description: "List files and folders in the workspace.",
    input_schema: schema({ path: text("Folder, relative to the workspace. Defaults to the top."), recursive: { type: "boolean" } }) },
  fs_read: { name: "fs_read", description: "Read a text file. Returns its sha256, which fs_write needs to replace it in full. Continue from next_offset for long files.",
    input_schema: schema({ path: text("File path"), offset: count("Character offset"), limit: count("Maximum characters") }, ["path"]) },
  fs_search: { name: "fs_search", description: "Find lines containing an exact string.",
    input_schema: schema({ query: text("Exact text"), path: text("File or folder to search") }, ["query"]) },
  fs_write: { name: "fs_write", description: "Change a file with edits, or pass content to create it or replace it in full. Prefer edits, which send only what changes. To replace a file, pass the sha256 from your latest read.",
    input_schema: schema({ path: text("File path"),
      edits: { type: "array", description: "Applied in order. Each find must match exactly one place.",
        items: schema({ find: text("Exact current text, with enough around it to be unique"), replace: text("New text") }, ["find", "replace"]) },
      content: text("Complete new contents"), expected_sha256: text("sha256 of the file being replaced. Optional with edits") }, ["path"]) },
  run_command: { name: "run_command", description: "Run a command the operator configured, such as the tests.",
    input_schema: schema({ name: text("Configured command name") }, ["name"]) },
};
const READ_ONLY = ["fs_list", "fs_read", "fs_search"];

const ARTIFACT_READ: ToolDef = { name: "artifact_read",
  description: "Read the full text of an upstream deliverable whose preview was truncated.",
  input_schema: schema({ artifact_ref: text("artifact_ref from your inputs"), offset: count("Character offset"), limit: count("Maximum characters") }, ["artifact_ref"]) };
const MESSAGE: ToolDef = { name: "swarm_message", description: "Send a message to your team lead.",
  input_schema: schema({ to: text("Use lead"), subject: text("Short subject"), body: text("Message") }, ["body"]) };

export const artifactRef = (deliverable: unknown) => `sha256:${sha256(JSON.stringify(deliverable ?? null))}`;

export function findArtifact(sw: SwarmRecord, ref: string) {
  const wanted = ref.startsWith("sha256:") ? ref : `sha256:${ref}`;
  return Object.values(sw.artifacts ?? {}).find((a) => (a.content_ref ??= artifactRef(a.deliverable)) === wanted);
}

/** Validate a swarm's grants up front. Returns the normalized map. */
export function validateGrants(allow: unknown, runtime: ExecutionRuntime): Record<string, string[]> {
  if (allow === undefined) return { "*": [...READ_ONLY] };
  if (!allow || typeof allow !== "object" || Array.isArray(allow)) throw new Error("execution.allow must map role IDs to tool names.");
  const out = Object.create(null) as Record<string, string[]>;
  for (const [role, tools] of Object.entries(allow)) {
    if (!Array.isArray(tools)) throw new Error(`execution.allow["${role}"] must be an array of tool names.`);
    for (const tool of tools) {
      if (typeof tool !== "string" || !Object.hasOwn(WORKSPACE_TOOLS, tool)) {
        throw new Error(`Unknown tool "${tool}" in execution.allow. Available: ${Object.keys(WORKSPACE_TOOLS).join(", ")}.`);
      }
      if (tool === "run_command" && !Object.keys(runtime.commands).length) {
        throw new Error("run_command needs at least one command in the server's execution config.");
      }
    }
    out[role] = [...new Set(tools as string[])];
  }
  return out;
}

/** Undefined when the profile limits no role. An allowlist that names no workspace tool isn't a limit. */
export function profileToolLimits(profile: RoleProfile | undefined): ToolLimit[] | undefined {
  const limits = [...(profile?.team_templates ?? []), ...(profile?.cross_cutting_teams ?? [])].flatMap((t) => t.specialists.map((s) => (
    { team_id: t.team_id, role_id: s.role_id, tools: (s.tool_allowlist ?? []).filter((tool) => Object.hasOwn(WORKSPACE_TOOLS, tool)) })));
  return limits.some((l) => l.tools.length) ? limits : undefined;
}

/**
 * What every set of limits allows a role. Undefined means no limit, and an empty list means no tools.
 * A team that a set doesn't know, such as a renamed one, gets only what every team with that role may use.
 */
export function toolLimit(sets: (ToolLimit[] | undefined)[], teamId: string, roleId: string): string[] | undefined {
  const lists = sets.flatMap((set = []) => {
    const same = set.filter((l) => l.role_id === roleId);
    const own = same.filter((l) => l.team_id === teamId);
    return (own.length ? own : same).flatMap((l) => l.tools.length ? [l.tools] : []);
  });
  return lists.length ? lists[0].filter((tool) => lists.every((list) => list.includes(tool))) : undefined;
}

/** A role entry replaces the "*" default. A limit can only narrow the grant. */
export function grantedTools(sw: SwarmRecord, roleId: string, limit?: string[]): string[] {
  const allow = sw.execution?.allow;
  if (!allow) return [];
  const granted = Object.hasOwn(allow, roleId) ? allow[roleId] : Object.hasOwn(allow, "*") ? allow["*"] : [];
  return granted.filter((t) => Object.hasOwn(WORKSPACE_TOOLS, t) && (!limit || limit.includes(t)));
}

export interface TaskTools {
  defs: ToolDef[];
  /** True when the task cannot be done by a model without tool calling. */
  required: boolean;
  refs: Set<string>;
  granted: Set<string>;
}

/** Tools for one task. Artifact access is limited to references its inputs name. */
export function toolsForTask(sw: SwarmRecord, task: TaskRecord, granted: string[], runtime?: ExecutionRuntime): TaskTools {
  const refs = new Set((JSON.stringify(task.spec.inputs ?? {}).match(/sha256:[0-9a-f]{64}/g) ?? []).filter((ref) => {
    const artifact = findArtifact(sw, ref);
    return artifact && (!sw.tasks[artifact.task_id]?.spec.private || task.spec.private || sw.config.privacy?.default_private);
  }));
  const defs = granted.map((name) => {
    if (name !== "run_command" || !runtime) return WORKSPACE_TOOLS[name];
    const names = Object.keys(runtime.commands);
    const some = names.filter((n) => runtime.commands[n].accepts_files);
    const about = names.map((n) => runtime.commands[n].description ? `${n}: ${runtime.commands[n].description}` : n).join("; ");
    return { ...WORKSPACE_TOOLS[name], description: `Run a command the operator configured. ${about}${runtime.container ?
      ` Runs in a Linux container${runtime.container.network ? "" : " without network access"}. .git and node_modules are read-only there.` : ""}`,
      input_schema: schema({ name: { type: "string", enum: names }, ...(some.length ? { files: { type: "array", items: { type: "string" },
        description: `Only for ${some.join(", ")}: run it on these existing files instead of everything` } } : {}) }, ["name"]) };
  });
  if (defs.length) defs.push(MESSAGE);
  if (refs.size) defs.push(ARTIFACT_READ);
  return { defs, required: granted.length > 0, refs, granted: new Set(granted) };
}

export interface ToolOutcome {
  result: Record<string, unknown>;
  /** What to log. File contents are represented by size and hash. */
  summary: Record<string, unknown>;
  mutated: boolean;
}

const str = (v: unknown, name: string) => {
  if (typeof v !== "string") throw new Error(`${name} must be a string.`);
  return v;
};
const optional = <T extends "string" | "number" | "boolean">(v: unknown, type: T, name: string) => {
  if (v !== undefined && v !== null && typeof v !== type) throw new Error(`${name} must be a ${type}.`);
  return (v ?? undefined) as (T extends "string" ? string : T extends "number" ? number : boolean) | undefined;
};

/** Execute one allowed call. Throws on refusal; the caller turns that into a tool result. */
export async function callTool(
  sw: SwarmRecord, tools: TaskTools, workspace: (() => Workspace | Promise<Workspace>) | undefined,
  name: string, input: Record<string, unknown>, signal: AbortSignal, trackChanges = false,
  /** Collects what each written file held before this task and what it holds now. */
  written?: Map<string, FileChange>
): Promise<ToolOutcome> {
  if (name === "artifact_read" && tools.refs.size) {
    const ref = str(input.artifact_ref, "artifact_ref");
    const artifact = tools.refs.has(ref) ? findArtifact(sw, ref) : undefined;
    if (!artifact) throw new Error("That artifact_ref is not part of this task's inputs.");
    const result = page(JSON.stringify(redactData(artifact.deliverable ?? null)), optional(input.offset, "number", "offset"), optional(input.limit, "number", "limit"));
    return { result: { artifact_ref: ref, ...result }, summary: { artifact_ref: ref, offset: result.offset }, mutated: false };
  }
  if (!tools.granted.has(name) || !workspace) throw new Error(`Tool "${name}" is not allowed for this specialist.`);
  const ws = await workspace();
  const at = optional(input.path, "string", "path");
  switch (name) {
    case "fs_list": {
      const recursive = optional(input.recursive, "boolean", "recursive");
      const result = await ws.exclusive(() => ws.list(at, recursive));
      return { result, summary: { path: result.path, entries: result.entries.length }, mutated: false };
    }
    case "fs_read": {
      const [file, offset, limit] = [str(at, "path"), optional(input.offset, "number", "offset"), optional(input.limit, "number", "limit")];
      const result = await ws.exclusive(() => ws.read(file, offset, limit));
      return { result, summary: { path: result.path, sha256: result.sha256, offset: result.offset }, mutated: false };
    }
    case "fs_search": {
      const query = str(input.query, "query");
      const result = await ws.exclusive(() => ws.search(query, at));
      return { result, summary: { query: redactSecrets(String(input.query)).slice(0, 200), matches: result.matches.length }, mutated: false };
    }
    case "fs_write": {
      const file = str(at, "path");
      const { edits } = input;
      if ((edits === undefined || edits === null) === (input.content === undefined || input.content === null)) throw new Error("Pass either edits or content.");
      const content = edits ? undefined : str(input.content, "content");
      const expected = optional(input.expected_sha256, "string", "expected_sha256");
      const result = await ws.exclusive(() => {
        if (signal.aborted) throw new Error("The swarm has stopped.");
        const before = written && ws.textForDiff(file);
        const done = content === undefined ? ws.edit(file, edits, expected) : ws.write(file, content, expected);
        written?.set(done.path, { path: done.path, before: written.has(done.path) ? written.get(done.path)!.before : before ?? null, after: ws.textForDiff(file) });
        return done;
      });
      return { result, summary: { ...result }, mutated: true };
    }
    case "run_command": {
      const command = str(input.name, "name");
      const asked = input.files ?? [];
      if (!Array.isArray(asked) || asked.some((f) => typeof f !== "string" || !f)) throw new Error("files must be an array of paths.");
      const changes: Record<string, unknown> = {};
      let files: string[] = [];
      const result = await ws.exclusive(async () => {
        files = ws.fileArguments(asked);
        if (!trackChanges) return ws.run(command, signal, files);
        const before = new Map<string, string>(), after = new Map<string, string>();
        const tracked = await ws.snapshot(before).catch(() => undefined);
        const output = await ws.run(command, signal, files);
        if (tracked && !ws.unsafe && await ws.snapshot(after).catch(() => undefined)) {
          const paths = [...new Set([...before.keys(), ...after.keys()])].filter(p => before.get(p) !== after.get(p));
          changes.paths = paths.slice(0, 256).map(p => redactSecrets(p));
          changes.omitted = Math.max(0, paths.length - 256);
        }
        return output;
      });
      return { result: { ...result }, mutated: true,
        summary: { command, ...(files.length ? { files: files.map((f) => redactSecrets(f)) } : {}), ...changes, exit_code: result.exit_code, output: result.output.slice(-2000), ...(result.error ? { error: result.error } : {}) } };
    }
    default: throw new Error(`Tool "${name}" is not available.`);
  }
}
