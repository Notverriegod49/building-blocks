import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FinalDeliverable, SwarmRecord } from "../types.js";
import { redactSecrets } from "../security.js";
import { inside, isProtected, type ExecutionRuntime } from "../tools/workspace.js";
import { fileOwners, report } from "./change-review.js";
import { getAutonomyState } from "./autonomy-runtime.js";

class Problem extends Error {}
type Git = (args: string[], input?: string) => string;

function repository<T>(runtime: ExecutionRuntime, workspace: string, fn: (git: Git, root: string) => T): T {
  const cwd = runtime.workspace(workspace).root;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-git-"));
  try {
    const hooks = path.join(dir, "hooks");
    fs.mkdirSync(hooks);
    const env: NodeJS.ProcessEnv = {};
    for (const key of ["PATH", "SystemRoot", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP",
      "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL",
      "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"]) env[key] = process.env[key];
    Object.assign(env, { GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0",
      GIT_ALLOW_PROTOCOL: "", GIT_ASKPASS: "", GIT_EDITOR: "", GCM_INTERACTIVE: "never" });
    const git: Git = (args, input) => {
      try {
        return execFileSync("git", ["-c", "core.hooksPath=" + hooks, "-c", "core.fsmonitor=false",
          "-c", "core.splitIndex=false", "-c", "gc.auto=0", "-c", "commit.gpgSign=false",
          "-c", "user.useConfigOnly=true", ...args], {
          cwd, env, input: input ?? "", windowsHide: true, timeout: 30000, maxBuffer: 64 << 20,
          stdio: "pipe", encoding: "utf8",
        });
      } catch { throw new Problem("Git " + args[0] + " failed. Check Git installation and repository settings."); }
    };
    let root;
    try { root = fs.realpathSync.native(git(["rev-parse", "--show-toplevel"]).trimEnd()); }
    catch { throw new Problem("The workspace requires a Git repository with Git on PATH."); }
    if (!inside(runtime.root, root) || !inside(root, cwd)) throw new Problem("Git repository must be within the execution root.");
    // Status reads the real index with optional writes disabled. All other index operations are private.
    const privateGit: Git = (args, input) => {
      if (args[0] !== "status") env.GIT_INDEX_FILE = path.join(dir, "index");
      else delete env.GIT_INDEX_FILE;
      return git(args, input);
    };
    return fn(privateGit, root);
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); }
}

function branchTip(git: Git, branch: string) {
  if (!branch || branch.startsWith("-") || redactSecrets(branch) !== branch) throw new Problem("Invalid branch name.");
  const ref = "refs/heads/" + branch;
  try { git(["check-ref-format", ref]); } catch { throw new Problem("Invalid branch name."); }
  return git(["for-each-ref", "--format=%(objectname)", ref]).trim();
}

export function startBranch(runtime: ExecutionRuntime, workspace: string, branch: string) {
  return repository(runtime, workspace, git => {
    if (branchTip(git, branch)) throw new Problem("Branch already exists. Choose a new branch.");
    if (git(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none", "--", "."]))
      throw new Problem("Start with a clean workspace. Commit or remove uncommitted and untracked changes first.");
    if (git(["config", "--type=bool", "--default=false", "--get", "core.sparseCheckout"]).trim() === "true")
      throw new Problem("Sparse checkouts aren't supported, because missing files would look deleted.");
    return { branch, base: git(["rev-parse", "--verify", "HEAD^{commit}"]).trim() };
  });
}

const LOCAL_PATH = /(?:\b[a-z]:[\\/]|\\\\|file:\/\/|(?<![\w.~/:-])\/(?:home|Users|root|tmp|var|private|mnt|opt|etc|usr|srv)\/)[^\s"'`)\]>,;]*/gi;

/** Untrusted text on one line, without secrets, local paths or control characters. */
function flat(value: string, limit: number) {
  return redactSecrets(value).replace(LOCAL_PATH, "[local path]").replace(/[\p{C}\p{Z}\s]+/gu, " ").trim().slice(0, limit);
}

/** For titles and commit messages. Can't mention anyone or refer to an issue. */
function plain(value: string, limit = 240) {
  return flat(value, limit).replace(/@(?=\w)/g, "").replace(/#(?=\d)/g, "").replace(/\bGH-(?=\d)/gi, "GH ").replace(/:\/\//g, ":");
}

/** For the description. Escaped, so it can't add structure, HTML, mentions or issue references. */
function prose(value: string, limit = 240) {
  return flat(value, limit).replace(/[\\`*_{}[\]<>#|~&$!]/g, "\\$&")
    .replace(/@|#(?=\d)|\bGH-(?=\d)|:(?=\/\/)/gi, "$&&#8203;");
}
const code = (value: string) => "`" + flat(value, 160).replace(/`/g, "'") + "`";

const TRUST: Record<string, string> = {
  executable: "The server ran this check.",
  human_verified: "A person approved this with a verified signature.",
  human_asserted: "Reported as a person's decision. Their identity wasn't verified.",
  host_asserted: "Claimed by the MCP client. The server didn't check it.",
  model_asserted: "Claimed by a model. The server didn't check it.",
  issue_scan: "No blocking issues were open.",
};

export type Draft = { title?: string; summary?: string };
function describe(sw: SwarmRecord, final: FinalDeliverable, draft?: Draft) {
  const review = getAutonomyState(sw)?.change_review;
  const r = review && report(review);
  const list = (items: string[], fallback: string) => items.length
    ? items.slice(0, 20).map(i => "- " + i).join("\n") + (items.length > 20 ? `\n- ${items.length - 20} more not shown.` : "")
    : fallback;
  const changes = final.team_deliverables.flatMap(t => t.artifacts.map(a => "**" + prose(t.team_id, 60) + ":** " + prose(a.objective)));
  const checks = final.gate_results.map(g => {
    const e = g.evidence, s = e?.suite;
    return [(g.passed ? "Passed: " : "Failed: ") + code(g.gate_id) + ".", TRUST[g.trust ?? ""] ?? "No evidence.",
      ...(e?.check.type === "command" ? ["Command " + code(e.check.command) + " exited with " + e.exit_code + "."] : []),
      ...(e?.check.type === "file" ? ["File " + code(e.check.path) + ", SHA-256 " + code(e.sha256 ?? "unknown") + "."] : []),
      ...(s ? [`${s.passed} tests passed, ${s.failures} failed, ${s.skipped} skipped.`] : [])].join(" ");
  });
  // Without a suggested title, use the request's first sentence. Cut long titles between words.
  const full = plain(draft?.title || sw.request.trim().split(/(?<=[.!?])\s|\n/)[0], 400).replace(/\.$/, "");
  const title = (full.length > 72 ? full.slice(0, 70).replace(/\s+\S*$/, "") + "…" : full) || "Swarm delivery";
  const body = ["## Summary", prose(draft?.summary || sw.request, 1200) || prose(title),
    "## Changes", list(changes, "No accepted tasks were recorded."),
    "## Checks", list(checks, "No checks were configured."),
    "## Combined review", r ? `Models reviewed the whole change. ${r.blocking_count} blocking and ${r.minor_count} minor findings are open.`
      + (r.complete ? "" : ` **The review is incomplete.** ${r.omitted} coverage gaps were recorded.`)
      + list([...r.minor.map(f => code(f.file) + " line " + f.line + ": " + prose(f.claim)),
        ...r.skipped.map(reason => "Not reviewed: " + prose(reason))], "").replace(/^(?=-)/, "\n\n") : "No combined review ran.",
    "## Known limits", list(["The checks ran on the final result only. Earlier commits may not build alone.",
      ...final.known_issues.map(i => prose(i))], "")].join("\n\n");
  return { title, body: redactSecrets(body) };
}

function teamMessage(final: FinalDeliverable, team: string) {
  const tasks = final.team_deliverables.find(t => t.team_id === team)?.artifacts.map(a => a.objective) ?? [];
  const subject = plain(team, 40) + ": " + (tasks.length === 1 ? plain(tasks[0], 72) : tasks.length + " accepted tasks");
  return subject + (tasks.length > 1 ? "\n\n" + tasks.slice(0, 20).map(o => "- " + plain(o)).join("\n") : "");
}

export function publishBranch(runtime: ExecutionRuntime, sw: SwarmRecord, final: FinalDeliverable, save: () => void, draft?: Draft) {
  const state = sw.git_output!;
  const { branch, base } = state;
  const previous = final.pull_request;
  const result = final.pull_request = { branch, base, ...(previous?.body ? { title: previous.title, body: previous.body } : describe(sw, final, draft)) } as NonNullable<FinalDeliverable["pull_request"]>;
  try {
    const workspace = sw.execution!.workspace;
    repository(runtime, workspace, (git, root) => {
      const tip = branchTip(git, branch);
      if (tip) {
        if (tip === state.pending && previous?.commits?.at(-1) === tip) {
          Object.assign(result, { commits: previous.commits, files: previous.files, commit: tip });
          return;
        }
        throw new Problem("Branch already exists. No ref was overwritten.");
      }
      const checkHead = () => {
        if (git(["rev-parse", "--verify", "HEAD"]).trim() !== base) throw new Problem("HEAD moved from the recorded base.");
      };
      checkHead();
      const prefix = git(["rev-parse", "--show-prefix"]).slice(0, -1);
      git(["read-tree", base]);
      git(["add", "-A", "--", "."]);
      const tree = git(["write-tree"]).trim();
      if (state.tree && state.tree !== tree) throw new Problem("Workspace changed since delivery.");
      state.tree = tree;
      const raw = git(["diff-index", "--cached", "--raw", "-z", "--no-renames", "--no-abbrev", base, "--", "."]).split("\0");
      if (!raw[0]) throw new Problem("Nothing changed in the workspace.");
      const owners = fileOwners(sw);
      const groups = new Map<string, string[]>(final.integration_order.map(id => [id, []]));
      const remaining: string[] = [];
      for (let i = 0; i < raw.length - 1; i += 2) {
        const [, mode, , oid] = raw[i].split(" ");
        const name = raw[i + 1];
        if (!name.startsWith(prefix) || name.includes("\uFFFD")) throw new Problem("Unsupported Git path.");
        const file = name.slice(prefix.length);
        if (name.split("/").some(isProtected)) throw new Problem("Protected path: " + redactSecrets(file));
        if (mode !== "000000") {
          if (mode === "160000") throw new Problem("Unsupported nested repository: " + redactSecrets(file));
          // The workspace is locked, so this is what git add read. One process per file would be slow.
          const full = path.join(root, name);
          const source = fs.lstatSync(full).isSymbolicLink() ? fs.readlinkSync(full) : fs.readFileSync(full, "utf8");
          if (redactSecrets(source) !== source)
            throw new Problem("Possible secret in " + redactSecrets(file));
        }
        const owner = sw.tasks[owners.get(file) ?? ""];
        const group = owner?.status === "accepted" && groups.get(owner.team_id) || remaining;
        group.push(mode + " " + oid + "\t" + name + "\0");
      }
      try { for (const role of ["AUTHOR", "COMMITTER"]) git(["var", "GIT_" + role + "_IDENT"]); }
      catch { throw new Problem("Configure your Git identity (user.name and user.email)."); }
      git(["read-tree", base]);
      let parent = base;
      const commits: string[] = [];
      function commit(entries: string[], subject: string) {
        if (!entries.length) return;
        git(["update-index", "-z", "--index-info"], entries.join(""));
        parent = git(["commit-tree", git(["write-tree"]).trim(), "-p", parent], subject + "\n").trim();
        commits.push(parent);
      }
      for (const [team, entries] of groups) commit(entries, teamMessage(final, team));
      commit(remaining, "Include remaining workspace changes");
      if (git(["write-tree"]).trim() !== tree) throw new Problem("Commit tree differs from the delivered workspace.");
      state.pending = parent;
      Object.assign(result, { commits, files: (raw.length - 1) / 2, problem: "Branch creation pending. Retry swarm_merge." });
      save();
      checkHead();
      git(["update-ref", "--no-deref", "refs/heads/" + branch, parent, "0".repeat(base.length)]);
      result.commit = parent;
      delete result.problem;
    });
  } catch (e) {
    result.problem = e instanceof Problem ? e.message : "Could not prepare local Git output.";
  }
}
