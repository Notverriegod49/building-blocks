import { offerTools, type ToolSet } from "./tool-list.js";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { localAgentConfig, type LocalAgentConfig, scopeAdapters, ProviderPolicy, type Credential, createDefaultAdapterRegistry, type AdapterRegistry, type McpSamplingBridge } from "./adapters/index.js";
import { MEDIEVAL_KNIGHT_EXAMPLE } from "./profiles/examples.js";
import { ProfileRegistry } from "./profiles/registry.js";
import { SwarmCoordinator, defaultCheckpoint, parseBroadcastAddress, resolveSafeCheckpointPath, type SwarmDefaults } from "./swarm/coordinator.js";
import { AutonomousJobs, type JobLimits } from "./swarm/jobs.js";
import type { AutonomyInitOptions, AutonomyOptions } from "./swarm/autonomy.js";
import { getCoordinatorInternals } from "./swarm/autonomy-runtime.js";
import { gateCheckSchema, issuePaths, planIssues } from "./swarm/plan-schema.js";
import { budgetTrackerOptionsFromConfig } from "./routing/pipeline.js";
import { VERSION } from "./version.js";
import { LiveViewer, type LiveViewerOptions } from "./viewer/live.js";
import { WatchedRuns } from "./viewer/watch.js";
import { PANEL_MIME, PANEL_TOOL_META, PANEL_URI, UI_EXTENSION, readPanel } from "./viewer/panel.js";
import type { ExecutionConfig } from "./tools/workspace.js";
import { findArtifact } from "./tools/specialist-tools.js";
import { reviewAcceptedWork } from "./swarm/host-review.js";
import { withoutBody } from "./swarm/pull-request.js";
import type { FinalDeliverable, BudgetConfig, ModelEntry, RoleProfile, SwarmPlan, TaskRecord } from "./types.js";

const resultMode = z.enum(["full", "summary"]).optional().describe("Default full. Summary omits inline delivery and reports has_final and final_uri.");

function finalLink(id: string, final: FinalDeliverable | null) {
  return { has_final: Boolean(final), final_uri: final ? `swarm://${id}/final` : null };
}

function deliveryResult(final: FinalDeliverable, mode: "full" | "summary" | undefined, coordinator: SwarmCoordinator) {
  if (mode !== "summary") return jsonText(final);
  const { team_deliverables, ...metadata } = final;
  const { checkpoint_path } = coordinator.getStatus(final.swarm_id);
  return jsonText({ ...metadata, pull_request: withoutBody(metadata.pull_request), checkpoint_path, ...finalLink(final.swarm_id, final) });
}

/** Models read these results, so there is no indentation to pay for. */
function jsonText(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
}

/** Leaves out the prompt, and the raw text when the parsed answer says the same. The record keeps both. */
function taskResult({ prompt_used: _prompt, raw_text, ...task }: TaskRecord) {
  return task.envelope ? task : { ...task, raw_text };
}

/** After a review the caller knows the task and the work. Only a new attempt can await a review or be blocked. */
function reviewedTask(record: TaskRecord) {
  if (record.status === "awaiting_review" || record.status === "blocked") return taskResult(record);
  const { envelope: _envelope, spec: _spec, raw_text: _raw, prompt_used: _prompt, ...task } = record;
  return task;
}

function errorResult(err: unknown) {
  const msg = err instanceof Error ? err.message : String(err);
  return { isError: true, content: [{ type: "text" as const, text: JSON.stringify({ error: msg }) }] };
}

const FamilySchema = z.string().trim().min(1).optional();
const ReviewPolicySchema = z.enum(["different_agent", "different_family"]).optional();
const ModelEntrySchema = z.object({
  provider: z.string(),
  family: FamilySchema,
  model: z.string().optional(),
  api_key_env: z.string().nullable().optional(),
  base_url: z.string().optional(),
  params: z
    .object({
      temperature: z.number().optional(),
      max_tokens: z.number().int().positive().optional(),
      top_p: z.number().optional(),
      stop: z.array(z.string()).optional(),
      thinking_level: z.enum(["minimal", "low", "medium", "high", "xhigh"]).optional().describe("Google and claude_code only."),
    })
    .optional(),
  tags: z.array(z.string()).optional(),
  cost_tier: z.number().int().min(0).max(4).optional(),
  context_window: z.number().int().positive().optional(),
  limits: z
    .object({
      max_concurrent: z.number().int().positive().optional(),
      requests_per_minute: z.number().int().positive().optional(),
      tokens_per_minute: z.number().int().positive().optional(),
    })
    .optional(),
  capabilities: z.record(z.string(), z.unknown()).optional(),
  in_pool: z.boolean().optional(),
});

/**
 * Budget options stay an open record for compatibility; the conservative-mode
 * keys are validated here so invalid combinations are rejected at the MCP
 * boundary before any coordinator work or provider call.
 */
const BudgetsSchema = z
  .record(z.string(), z.unknown())
  .superRefine((value, ctx) => {
    try {
      budgetTrackerOptionsFromConfig(value as Partial<BudgetConfig>);
    } catch (e) {
      ctx.addIssue((e as Error).message);
    }
  })
  .describe(
    "token_budget_total, cost_ceiling, cost_units, per_provider. conservative: true with worst_case_output_tokens reserves each call's worst case before making it."
  );

const TeamChoiceInput = z.object({
  team_id: z.string().describe("A suggested team, or a new ID"),
  like: z.string().optional().describe("For a new ID: the suggested team whose lead and roles it copies"),
  mandate: z.string().optional(),
  owns: z.array(z.string()).optional().describe("Paths or topics"),
  specialists: z.number().int().positive().optional().describe("Total, spread over its roles"),
  after: z.array(z.string()).optional().describe("Teams whose accepted work it needs first. Autonomous runs wait for it. If you dispatch, keep this order yourself"),
});

/** Shape and defaults for swarm_plan. swarm_validate_plan applies the same ones. */
const PlanInput = z.object({
  swarm_id: z.string(),
  profile_id: z.string().optional(),
  domain: z.string(),
  complexity: z.enum(["S", "M", "L", "XL"]),
  deliverables: z.array(
    z.object({
      id: z.string(),
      description: z.string(),
      acceptance: z.array(z.string()),
    })
  ),
  teams: z.array(
    z.object({
      team_id: z.string(),
      name: z.string().optional(),
      lead_title: z.string(),
      lead_model: z.string().optional(),
      mandate: z.string(),
      specialists: z.array(
        z.object({
          role_id: z.string(),
          title: z.string().optional(),
          count: z.number().int().positive(),
          model: z.string().optional(),
          task_seeds: z.array(z.string()).optional(),
        })
      ),
      consumes: z.array(z.string()),
      produces: z.array(z.string()),
      optional: z.boolean().optional(),
      owns: z.array(z.string()).optional(),
      does_not_own: z.array(z.string()).optional(),
      like: z.string().optional(),
      after: z.array(z.string()).optional(),
    })
  ),
  contracts: z.array(z.record(z.string(), z.unknown())).default([]),
  integration_order: z.array(z.string()),
  gates: z.array(z.record(z.string(), z.unknown())).default([]),
  style_guide: z.record(z.string(), z.unknown()).default({}),
  adaptation_notes: z.array(z.string()).optional(),
});

const TrustSchema = z.enum(["executable", "executable_or_human"]).optional().describe("Required for every gate. Repeat on resume.");
const ExecutionSchema = z
  .object({
    pull_request: z.strictObject({ branch: z.string().optional() }).optional()
      .describe("Create a local branch and PR draft on full delivery. Requires a clean Git workspace."),
    isolation: z.enum(["shared", "task"]).optional(),
    workspace: z.string().describe("Existing directory, relative to the operator's execution root"),
    allow: z.record(z.string(), z.array(z.string())).optional()
      .describe('Tools by role_id, with "*" as the default: fs_list, fs_read, fs_search, fs_write, run_command. Omit for read-only access.'),
    required_gates: z.array(z.strictObject({
      gate_id: z.string(), teams: z.array(z.string().min(1)).min(1).optional(), owner: z.enum(["orchestrator", "team_lead"]).default("orchestrator"), criteria: z.array(z.string()),
      requires_human: z.boolean().optional(), check: gateCheckSchema,
    })).optional().describe("Executable gates that every plan for this swarm must keep"),
  })
  .describe("Give specialists tools in a workspace. Requires execution settings in the server config file. Not available over HTTP.");

export interface CreateServerOptions {
  /** Operator settings. Tool callers can't change them. */
  execution?: ExecutionConfig;
  jobLimits?: JobLimits;
  /** Shows running swarms in a local browser page. Off without this. */
  viewer?: LiveViewerOptions;
  requireUserMessages?: boolean;
  /** Models, budgets and limits for swarms that don't name their own. */
  defaults?: SwarmDefaults;
  /** Which tools to list. All by default. */
  tools?: ToolSet;
  /** Operator settings for the claude_code provider. */
  localAgents?: LocalAgentConfig;
  adapters?: AdapterRegistry;
  profiles?: ProfileRegistry;
  credentials?: Credential[];
  initialModels?: Record<string, ModelEntry>;
  samplingBridge?: McpSamplingBridge;
}

/** Clients pass this to the model. A swarm that runs out of sight looks stuck to the user. */
const VIEWER_INSTRUCTIONS =
  "Let the user watch each swarm. Start swarms with these tools, with background: true for autonomous runs, so that a live panel can appear in the chat. " +
  "If the chat app has a built-in browser that you can open, open viewer_url there. Otherwise give the user the link. " +
  "If you must run a swarm from a script or another server, call swarm_watch with its checkpoint file right after it starts.";

export function createBuildingBlocksServer(opts: CreateServerOptions = {}): {
  server: McpServer;
  coordinator: SwarmCoordinator;
  jobs: AutonomousJobs;
} {
  const server = new McpServer(
    { name: "building-blocks", version: VERSION },
    {
      capabilities: { tools: {}, resources: {}, prompts: {}, logging: {} },
      ...(opts.viewer && opts.viewer.mode !== "off" && { instructions: VIEWER_INSTRUCTIONS }),
    }
  );

  const defaultBridge: McpSamplingBridge = {
    supportsSampling: () => {
      const caps = server.server.getClientCapabilities();
      return Boolean(caps && caps.sampling);
    },
    createMessage: async (params) => {
      const res = await server.server.createMessage({
        messages: params.messages,
        systemPrompt: params.systemPrompt,
        maxTokens: params.maxTokens,
        temperature: params.temperature,
        stopSequences: params.stopSequences,
        modelPreferences: params.modelPreferences,
      });
      return {
        role: res.role,
        content: res.content as { type: string; text?: string },
        model: res.model,
        stopReason: res.stopReason,
      };
    },
  };

  const { registry: defaultRegistry, inheritAdapter } = createDefaultAdapterRegistry(
    opts.samplingBridge ?? defaultBridge,
    new ProviderPolicy(opts.initialModels, opts.credentials),
    { config: localAgentConfig(opts.localAgents), agentFolders: opts.execution ? [opts.execution.root] : [] }
  );
  const adapters = opts.adapters && (opts.initialModels || opts.credentials)
    ? scopeAdapters(opts.adapters, defaultRegistry)
    : opts.adapters ?? defaultRegistry;
  const coordinator = new SwarmCoordinator({
    adapters,
    inheritAdapter,
    profiles: opts.profiles,
    initialModels: opts.initialModels,
    execution: opts.execution,
    defaults: opts.defaults,
  });
  const jobs = new AutonomousJobs(coordinator, opts.jobLimits);
  const priorClose = server.server.onclose;
  const watched = new WatchedRuns(id => viewer?.changed(id));
  const swarms = {
    // A watched swarm can be resumed here later. Then this server's own record counts.
    getSwarm: (id: string) => watched.has(id) && !coordinator.listSwarms().includes(id) ? watched.get(id) : coordinator.getSwarm(id),
    listSwarms: () => [...new Set([...coordinator.listSwarms(), ...watched.ids()])],
    activities: (id: string) => coordinator.activities(id),
  };
  const viewer: LiveViewer | undefined = opts.viewer && opts.viewer.mode !== "off" ? new LiveViewer(swarms, opts.viewer, () => {
    const ui = server.server.getClientCapabilities()?.extensions?.[UI_EXTENSION] as { mimeTypes?: unknown } | undefined;
    return Array.isArray(ui?.mimeTypes) && ui.mimeTypes.includes(PANEL_MIME);
  }) : undefined;
  if (viewer) coordinator.onChange = id => viewer.changed(id);
  const panelMeta = viewer && { _meta: PANEL_TOOL_META };
  /** Tool result with a link to the live page, once there is one. */
  const withViewer = async (data: object, starting = false) => {
    const viewer_url = await viewer?.url(starting);
    return jsonText(viewer_url ? { ...data, viewer_url } : data);
  };
  server.server.onclose = () => { jobs.close(); watched.close(); viewer?.close(); priorClose?.(); };

  // ---------------------------------------------------------------------------
  // TOOLS (15 core tools matching SWARM_MCP.md §6.1 + validation + 5 autonomous runtime tools)
  // ---------------------------------------------------------------------------

  server.registerTool(
    "swarm_init",
    {
      ...panelMeta,
      description:
        "Start a swarm that you drive yourself. Returns a suggested plan sized to the request, your orchestrator prompt and what each provider will receive. Next: swarm_plan. To have the server run everything instead, use swarm_run_autonomous.",
      inputSchema: {
        request: z.string().min(1).describe("What the user wants built or solved"),
        profile_hint: z.string().optional().describe("Optional profile_id (e.g. 3d_character, software_project, custom); otherwise auto-classified"),
        complexity: z.enum(["S", "M", "L", "XL", "auto"]).default("auto"),
        specialist_model: z
          .object({
            provider: z.string(),
            family: FamilySchema,
            model: z.string(),
            api_key_env: z.string().nullable().optional(),
            base_url: z.string().optional(),
            temperature: z.number().optional(),
            max_tokens: z.number().int().positive().optional(),
            tags: z.array(z.string()).optional(),
            cost_tier: z.number().int().min(0).max(4).optional(),
            context_window: z.number().int().positive().optional(),
          })
          .optional()
          .describe('Shorthand: one model for all specialists. Expanded into models + tiers.specialist. {"provider":"claude_code","model":"sonnet"} uses the Claude Code on this computer without an API key.'),
        models: z.record(z.string(), ModelEntrySchema).optional().describe("Named model registry (alias -> entry). Credentials use api_key_env names only."),
        model_bindings: z
          .object({
            tiers: z.object({
              orchestrator: z.string().optional(),
              team_lead: z.string().optional(),
              specialist: z.string(),
            }),
            teams: z
              .record(
                z.string(),
                z.object({
                  team_lead: z.string().optional(),
                  specialist: z.string().optional(),
                })
              )
              .optional(),
            roles: z.record(z.string(), z.string()).optional(),
          })
          .optional(),
        fallbacks: z.record(z.string(), z.array(z.string())).optional(),
        global_default: z.string().optional(),
        host_model_fallback: z.string().optional(),
        model_selection: z.enum(["static", "assisted"]).default("static"),
        model_pool: z.array(z.string()).optional(),
        budgets: BudgetsSchema.optional(),
        prompt_adapters: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
        privacy: z.object({ default_private: z.boolean().optional() }).optional(),
        retry: z.record(z.string(), z.unknown()).optional(),
        limits: z.record(z.string(), z.unknown()).optional(),
        constraints: z
          .object({
            max_teams: z.number().int().positive().optional(),
            token_budget_total: z.number().int().positive().optional(),
            must_include_teams: z.array(z.string()).optional(),
            must_exclude_teams: z.array(z.string()).optional(),
          })
          .optional(),
        reference_material: z.array(z.string()).max(100).optional().describe("Texts the work depends on. Planner and lead prompts show up to 24,000 characters in total. Each task lists the items its specialist gets."),
        skip_validation_pings: z.boolean().optional().describe("Skip adapter validate() checks during init (useful for offline planning)"),
        checkpoint_path: z.string().optional().describe("Optional JSON file path to checkpoint swarm state after each phase"),
        message_policy: z
          .enum(["host_asserted", "user_only"])
          .optional()
          .describe("Who may send swarm_message: host_asserted (default) lets you send as an agent, user_only accepts only from=user."),
        partial_delivery: z.boolean().optional().describe("Include verified teams on early stop."),
        review_policy: ReviewPolicySchema,
        minimum_gate_trust: TrustSchema,
        execution: ExecutionSchema.optional(),
      },
    },
    async (args) => {
      try {
        const res = await coordinator.initSwarm(args as Parameters<SwarmCoordinator["initSwarm"]>[0]);
        return withViewer(res);
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.registerTool(
    "swarm_plan",
    {
      description:
        "Validate and install the swarm's plan. To use the suggested plan, send only swarm_id. To resize it, add teams: contracts, gates and order follow by themselves. Send plan, a complete SwarmPlan, only when neither fits.",
      inputSchema: {
        swarm_id: z.string().optional().describe("Swarm whose suggested plan to use"),
        teams: z.array(TeamChoiceInput).min(1).optional().describe("Every team to use. Suggested teams you leave out are dropped."),
        plan: PlanInput.optional(),
        strict_staffing: z.boolean().optional().describe("If true, reject plans below the profile's recommended minimum team/specialist count"),
      },
    },
    async (args) => {
      try {
        const opts = { strict_staffing: args.strict_staffing };
        if (args.plan) {
          if (args.teams || (args.swarm_id && args.swarm_id !== args.plan.swarm_id)) {
            return errorResult("Send either plan, or swarm_id with optional teams.");
          }
          return jsonText(coordinator.submitPlan(args.plan as unknown as SwarmPlan, opts));
        }
        if (!args.swarm_id) return errorResult("Send swarm_id to use the suggested plan, or a complete plan.");
        const { plan, ...res } = coordinator.submitPlan(coordinator.planFromSuggestion(args.swarm_id, args.teams), opts);
        // The caller has seen the suggested plan. Repeat only what changed.
        return jsonText(args.teams ? { ...res, teams: plan.teams, contracts: plan.contracts, integration_order: plan.integration_order } : res);
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.registerTool(
    "swarm_validate_plan",
    {
      description:
        "Dry-run a SwarmPlan without installing it. Applies the same checks as swarm_plan and returns every problem at once with its field path, plus the active limits. Malformed plans return valid=false instead of a tool error.",
      inputSchema: {
        swarm_id: z.string(),
        plan: z.record(z.string(), z.unknown()).describe("Candidate SwarmPlan. Any shape is accepted so that structural errors can be reported."),
        strict_staffing: z.boolean().optional().describe("Treat the profile's staffing floor as an error, as swarm_plan does with the same flag"),
      },
    },
    async (args) => {
      try {
        const opts = { strict_staffing: args.strict_staffing };
        const candidate = { contracts: [], gates: [], style_guide: {}, ...args.plan };
        const submitted = PlanInput.safeParse(args.plan);
        if (!submitted.success) {
          const preview = coordinator.previewPlan(args.swarm_id, candidate, opts);
          return jsonText(preview.valid ? { ...preview, valid: false, stage: "structure", errors: issuePaths(submitted.error) } : preview);
        }
        const preview = coordinator.previewPlan(args.swarm_id, submitted.data, opts);
        // swarm_plan drops fields it does not know. Say so, since they are often typos.
        const dropped = planIssues(candidate).filter((issue) => !preview.errors.includes(issue));
        return jsonText({ ...preview, warnings: [...preview.warnings, ...dropped.map((issue) => `Ignored by swarm_plan: ${issue}`)] });
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.registerTool(
    "swarm_spawn_team",
    {
      description:
        "Instantiate a team lead and its full specialist roster (or all planned teams if team_id is omitted), resolving model aliases and assembling layered lead prompts.",
      inputSchema: {
        swarm_id: z.string(),
        team_id: z.string().optional().describe("Specific team_id to spawn, or omit to spawn every team in the plan"),
      },
    },
    async (args) => {
      try {
        coordinator.assertManualMutation(args.swarm_id);
        return jsonText(coordinator.spawnTeam(args.swarm_id, args.team_id));
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.registerTool(
    "swarm_dispatch",
    {
      description:
        "Give one specialist a task and run it. Its model comes from the task, role, team, tier, then global binding. Returns the checked result envelope.",
      inputSchema: {
        swarm_id: z.string(),
        team_id: z.string(),
        specialist_role: z.string(),
        agent_id: z.string().optional(),
        replaces: z.string().optional().describe("Accepted task to correct after swarm_review_change. Passes its findings along"),
        execute: z.boolean().default(true).describe("Execute immediately via provider adapter (true) or only enqueue and return assembled prompt (false)"),
        task: z.object({
          objective: z.string().min(1),
          inputs: z.record(z.string(), z.unknown()).optional(),
          reference_material: z.array(z.number().int().nonnegative()).max(100).optional().describe("Items of the swarm's reference_material this specialist needs, by position from 0"),
          constraints: z.array(z.string()).optional(),
          output_spec: z.string().min(1).describe("What the deliverable holds. It is always a JSON object, so put a list or plain text in a named field."),
          output_schema: z.record(z.string(), z.unknown()).optional(),
          acceptance: z.array(z.string()).min(1),
          depends_on: z.array(z.string()).optional(),
          model: z.string().optional().describe("Optional one-off task override model alias"),
          private: z.boolean().optional(),
          optional: z.boolean().optional(),
          requires_vision: z.boolean().optional(),
        }),
      },
    },
    async (args) => {
      try {
        coordinator.assertManualMutation(args.swarm_id);
        const record = await coordinator.dispatchTask(args as Parameters<SwarmCoordinator["dispatchTask"]>[0]);
        return jsonText(args.execute === false ? record : taskResult(record));
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.registerTool(
    "swarm_status",
    {
      description: "Current state of a swarm: phase, teams, task counts, open issues, fallbacks, and token and cost budgets.",
      inputSchema: { swarm_id: z.string() },
    },
    async (args) => {
      try {
        return withViewer(coordinator.getStatus(args.swarm_id));
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.registerTool(
    "swarm_review",
    {
      description:
        "Review a specialist task deliverable (accept, revise, or reject). Enforces max_review_rounds, unblocks dependent tasks on accept, optionally auto-redispatches with feedback on revise, and escalates/logs issues when exhausted.",
      inputSchema: {
        swarm_id: z.string(),
        task_id: z.string(),
        verdict: z.enum(["accept", "revise", "reject"]),
        feedback: z.array(z.string()).optional(),
        reviewer: z.string().optional(),
        auto_redispatch: z.boolean().default(false).describe("Immediately re-run the specialist with feedback when verdict is revise"),
      },
    },
    async (args) => {
      try {
        coordinator.assertManualMutation(args.swarm_id);
        const result = await coordinator.reviewTask(args);
        return jsonText({ ...result, task: reviewedTask(result.task) });
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.registerTool(
    "swarm_review_change",
    {
      description:
        "Have independent reviewers check all accepted code together before swarm_merge. swarm_id alone starts or continues the review. The server calls the reviewers if it can reach a model. Otherwise it returns open_reviews for your subagents: each gets its brief with review_id, then sends findings or confirmed. Blocking findings stop the merge.",
      inputSchema: {
        swarm_id: z.string(),
        passes: z.array(z.enum(["correctness", "security", "tests", "consistency"])).max(4).optional().describe("Default: one reviewer for a small change, else all. List them for separate reviewers. [] reviews each team only"),
        reviewer_model: z.string().optional().describe("Model alias that reviews. Default: the orchestrator's"),
        review_id: z.string().optional().describe("Alone: get the brief. With findings or confirmed: answer it"),
        reviewer: z.string().max(200).optional().describe("Your model name, shown to the user"),
        findings: z.array(z.strictObject({ file: z.string().min(1).max(300), line: z.number().int().positive(), severity: z.enum(["blocker", "major", "minor"]),
          claim: z.string().min(1).max(300), evidence: z.string().min(1).max(240).describe("Exact quote starting on that line"), suggested_fix: z.string().min(1).max(300) })).max(8).optional(),
        confirmed: z.array(z.number().int().min(0).max(31)).max(32).optional().describe("For a second_opinion: indices of real defects"),
      },
    },
    async (args) => {
      try {
        return jsonText(await reviewAcceptedWork(coordinator, args));
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.registerTool(
    "swarm_message",
    {
      description:
        "Send a message inside a swarm. Specialists may write to their lead; leads to their specialists, the orchestrator and leads they share a contract with. While a swarm runs autonomously, only from: \"user\" is accepted. In a host-driven swarm you may send as an agent, and the message is marked as asserted by the host. Closed swarms refuse mail.",
      inputSchema: {
        swarm_id: z.string(),
        from: z.string().describe("\"user\", or an agent_id in a swarm you drive yourself"),
        to: z.string().describe("agent_id, \"lead\", \"orchestrator\", \"team:<id>\" (its lead) or \"team:<id>:all\" (everyone in it)"),
        body: z.string(),
        subject: z.string().optional(),
        contract_id: z.string().optional(),
      },
    },
    async (args) => {
      try {
        if (opts.requireUserMessages && args.from !== "user") throw new Error("External messages require user sender");
        if (parseBroadcastAddress(args.to)) {
          return jsonText(coordinator.broadcastToTeam(args, { origin: "mcp" }));
        }
        return jsonText(coordinator.sendMessage(args, { origin: "mcp" }));
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.registerTool(
    "swarm_contract_update",
    {
      description: "Propose, approve, or reject a mid-run interface contract change request. Approved updates bump the contract version and notify affected teams.",
      inputSchema: {
        swarm_id: z.string(),
        action: z.enum(["propose", "approve", "reject"]),
        contract_id: z.string(),
        request_id: z.string().optional(),
        proposed_by: z.string().optional(),
        reason: z.string().optional(),
        changes: z.record(z.string(), z.unknown()).optional(),
        decision_notes: z.string().optional(),
      },
    },
    async (args) => {
      try {
        return jsonText(coordinator.contractUpdate(args as Parameters<SwarmCoordinator["contractUpdate"]>[0]));
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.registerTool(
    "swarm_merge",
    {
      description: "Integrate accepted team deliverables in integration_order, run any executable gate checks, evaluate final gates, assemble the FinalDeliverable, and publish it to swarm://{id}/final. Use result_mode=summary to fetch delivery separately.",
      inputSchema: {
        result_mode: resultMode,
        swarm_id: z.string(),
        summary: z.string().optional(),
        gate_results: z
          .array(z.object({ gate_id: z.string(), passed: z.boolean(), signed_decision: z.string().max(256).optional(), notes: z.string().optional(),
            scores: z.array(z.strictObject({ name: z.string(), value: z.union([z.boolean(), z.int()]), reason: z.string() })).optional(),
          }))
          .optional(),
        handoff_notes: z.record(z.string(), z.string()).optional(),
      },
    },
    async (args) => {
      try {
        return deliveryResult(await coordinator.checkAndMerge(args), args.result_mode, coordinator);
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.registerTool(
    "swarm_list_profiles",
    {
      description: "List all built-in and custom role profiles (including team counts, specialist roles, scale rules, and minimum staffing floors).",
      inputSchema: {
        include_details: z.boolean().default(false),
      },
    },
    async (args) => {
      const list = coordinator.profiles.list();
      if (args.include_details) return jsonText(list);
      return jsonText(
        list.map((p) => {
          const allTeams = [...p.team_templates, ...p.cross_cutting_teams];
          const specCount = allTeams.reduce(
            (acc, t) => acc + t.specialists.reduce((sAcc, s) => sAcc + (s.default_count ?? 1), 0),
            0
          );
          return {
            profile_id: p.profile_id,
            domain: p.domain,
            description: p.description,
            orchestrator_title: p.orchestrator_title,
            team_count: allTeams.length,
            default_specialist_count: specCount,
            min_staffing: p.min_staffing,
            builtin: Boolean(p.builtin),
          };
        })
      );
    }
  );

  server.registerTool(
    "swarm_register_profile",
    {
      description: "Register or update a custom role profile (e.g. produced by the unknown-domain meta-prompt).",
      inputSchema: {
        profile: z.record(z.string(), z.unknown()).describe("RoleProfile object matching SWARM_MCP.md §3.2"),
      },
    },
    async (args) => {
      try {
        return jsonText(coordinator.profiles.registerCustom(args.profile as unknown as RoleProfile));
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.registerTool(
    "swarm_list_models",
    {
      description: "List registered model aliases with providers, tags, cost tier, context window, capabilities, env-var status (never raw keys), and current usage.",
      inputSchema: {
        swarm_id: z.string().optional(),
      },
    },
    async (args) => {
      try {
        return jsonText(coordinator.listModels(args.swarm_id));
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.registerTool(
    "swarm_register_model",
    {
      description: "Add or update a named model alias in the registry. Credentials must be passed by api_key_env variable name only, never raw keys.",
      inputSchema: {
        alias: z.string().min(1),
        provider: z.string().min(1),
        family: FamilySchema,
        model: z.string().optional(),
        api_key_env: z.string().nullable().optional(),
        base_url: z.string().optional(),
        params: z.record(z.string(), z.unknown()).optional(),
        tags: z.array(z.string()).optional(),
        cost_tier: z.number().int().min(0).max(4).optional(),
        context_window: z.number().int().positive().optional(),
        limits: z.record(z.string(), z.unknown()).optional(),
        capabilities: z.record(z.string(), z.unknown()).optional(),
        in_pool: z.boolean().default(true),
        skip_validate: z.boolean().default(false),
        swarm_id: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const { alias, skip_validate, swarm_id, ...entry } = args;
        return jsonText(
          await coordinator.registerModel(alias, entry as unknown as Omit<ModelEntry, "alias">, {
            skip_validate,
            swarm_id,
          })
        );
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.registerTool(
    "swarm_set_binding",
    {
      description: "Change a tier, team, or specialist role model binding. Applies to tasks not yet dispatched.",
      inputSchema: {
        swarm_id: z.string().optional(),
        scope: z.enum(["tier", "team", "role"]),
        target: z.string().describe("tier name, team_id, or role_id"),
        agent_tier: z.enum(["team_lead", "specialist"]).optional().describe("Required when scope is team"),
        alias: z.string(),
      },
    },
    async (args) => {
      try {
        return jsonText(coordinator.setBinding(args));
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.registerTool(
    "swarm_terminate",
    {
      description: "Stop a swarm and return partial integrated results. Use result_mode=summary to fetch delivery separately.",
      inputSchema: {
        result_mode: resultMode,
        swarm_id: z.string(),
        reason: z.string().optional(),
      },
    },
    async (args) => {
      try {
        return deliveryResult(coordinator.terminateSwarm(args.swarm_id, args.reason), args.result_mode, coordinator);
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.registerTool(
    "swarm_run_autonomous",
    {
      ...panelMeta,
      description:
        "Run a whole mission with one request: the swarm plans, splits the work, does it, reviews it and delivers. Best when the work has parts that don't wait for each other. One agent does a single small change for fewer tokens. Set background=true to get a job_id at once, follow it with swarm_job_status, and show the live panel from the start in chats that support it. A run that needs a human decision pauses as awaiting_human. Continue it with swarm_id and human_gate_results. Cancelling stops new model calls, while calls already running finish. Returns a run summary without prompts or keys.",
      inputSchema: {
        result_mode: resultMode,
        background: z.boolean().optional(),
        job_timeout_ms: z.number().int().positive().max(2147483647).optional().describe("Background deadline including queue wait, capped by server policy."),
        request: z.string().min(1).optional().describe("Mission for a NEW run. Mutually exclusive with swarm_id."),
        swarm_id: z.string().optional().describe("Continue an existing run (after awaiting_human pause or swarm_resume). Mutually exclusive with request."),
        profile_hint: z.string().optional(),
        complexity: z.enum(["S", "M", "L", "XL", "auto"]).optional(),
        specialist_model: z
          .object({
            provider: z.string(),
            family: FamilySchema,
            model: z.string(),
            api_key_env: z.string().nullable().optional(),
            base_url: z.string().optional(),
            temperature: z.number().optional(),
            max_tokens: z.number().int().positive().optional(),
            tags: z.array(z.string()).optional(),
            cost_tier: z.number().int().min(0).max(4).optional(),
            context_window: z.number().int().positive().optional(),
          })
          .optional()
          .describe("Shorthand: one model for the swarm. Leads and planner use the host's model if the host runs model calls for servers, else this one. {\"provider\":\"claude_code\",\"model\":\"sonnet\"} uses the Claude Code on this computer without an API key. Leave models out entirely to use the server's defaults."),
        models: z.record(z.string(), ModelEntrySchema).optional(),
        model_bindings: z
          .object({
            tiers: z.object({
              orchestrator: z.string().optional(),
              team_lead: z.string().optional(),
              specialist: z.string(),
            }),
            teams: z.record(z.string(), z.object({ team_lead: z.string().optional(), specialist: z.string().optional() })).optional(),
            roles: z.record(z.string(), z.string()).optional(),
          })
          .optional()
          .describe("Bind orchestrator/team_lead tiers to real models for autonomous reasoning (defaults to host sampling)."),
        budgets: BudgetsSchema.optional(),
        limits: z.record(z.string(), z.unknown()).optional(),
        constraints: z
          .object({
            max_teams: z.number().int().positive().optional(),
            token_budget_total: z.number().int().positive().optional(),
            must_include_teams: z.array(z.string()).optional(),
            must_exclude_teams: z.array(z.string()).optional(),
          })
          .optional(),
        model_selection: z.enum(["static", "assisted"]).optional(),
        model_pool: z.array(z.string()).optional(),
        fallbacks: z.record(z.string(), z.array(z.string())).optional(),
        global_default: z.string().optional(),
        host_model_fallback: z.string().optional(),
        privacy: z.object({ default_private: z.boolean().optional() }).optional(),
        retry: z.record(z.string(), z.unknown()).optional(),
        prompt_adapters: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
        reference_material: z.array(z.string()).max(100).optional().describe("Texts the work depends on. Planner and lead prompts show up to 24,000 characters in total. Each task lists the items its specialist gets."),
        skip_validation_pings: z.boolean().optional(),
        checkpoint_path: z.string().optional().describe("Checkpoint filename. New runs get an automatic auto-*.json checkpoint when omitted."),
        checkpoint: z.boolean().optional().describe("Set false to disable the automatic checkpoint for a new run. Mutually exclusive with checkpoint_path."),
        message_policy: z
          .enum(["host_asserted", "user_only"])
          .optional()
          .describe("Who may send swarm_message. Autonomous runs accept only the user."),
        partial_delivery: z.boolean().optional().describe("Include verified teams on early stop."),
        review_policy: ReviewPolicySchema,
        minimum_gate_trust: TrustSchema,
        execution: ExecutionSchema.optional(),
        staffing: z
          .object({
            target_teams: z.number().int().positive().optional(),
            target_specialists: z.number().int().positive().optional(),
          })
          .optional()
          .describe("Deterministically scale the profile's suggested plan toward these targets (within limits)."),
        strict_staffing: z.boolean().optional().describe("Reject plans below profile minimum staffing floors (default true)."),
        strict_gates: z.boolean().optional().describe("Refuse delivery unless every gate passes and required teams are complete (default true)."),
        max_model_calls: z.number().int().positive().optional().describe("Hard cap on total model calls across all tiers (default 400)."),
        max_integration_rounds: z.number().int().positive().optional().describe("Orchestrator integration/rework decision rounds (default 4)."),
        max_lead_rounds: z.number().int().positive().optional().describe("Follow-up reasoning rounds per team lead (default 4)."),
        change_review: z.enum(["team", "full"]).optional(),
        change_review_passes: z.array(z.enum(["correctness", "security", "tests", "consistency"])).min(1).max(4).optional(),
        max_rework_rounds: z.number().int().nonnegative().optional().describe("Orchestrator-initiated rework rounds (default 2)."),
        human_gate_results: z
          .array(z.object({ gate_id: z.string(), passed: z.boolean(), signed_decision: z.string().max(256).optional(), notes: z.string().optional() }))
          .optional()
          .describe("Human decisions for requires_human gates; applied before continuing a paused run."),
        retry_interrupted: z
          .boolean()
          .optional()
          .describe("With swarm_id: run tasks again that a crash interrupted, though they may already have been paid for. Default false."),
      },
    },
    async (args, extra) => {
      try {
        if (args.checkpoint === false && args.execution?.isolation === "task") throw new Error("Task isolation requires checkpoints.");
        if (args.checkpoint === false && args.checkpoint_path) throw new Error("checkpoint=false conflicts with checkpoint_path");
        const automatic = args.request && !args.swarm_id && !args.checkpoint_path && args.checkpoint !== false ? defaultCheckpoint() : {};
        const init: AutonomyInitOptions = {
          specialist_model: args.specialist_model,
          models: args.models as AutonomyInitOptions["models"],
          model_bindings: args.model_bindings as AutonomyInitOptions["model_bindings"],
          budgets: args.budgets as AutonomyInitOptions["budgets"],
          limits: args.limits as AutonomyInitOptions["limits"],
          constraints: args.constraints,
          model_selection: args.model_selection,
          model_pool: args.model_pool,
          fallbacks: args.fallbacks,
          global_default: args.global_default,
          host_model_fallback: args.host_model_fallback,
          privacy: args.privacy,
          retry: args.retry as AutonomyInitOptions["retry"],
          prompt_adapters: args.prompt_adapters as AutonomyInitOptions["prompt_adapters"],
          reference_material: args.reference_material,
          skip_validation_pings: args.skip_validation_pings,
          checkpoint_path: args.checkpoint_path ?? automatic.path,
          message_policy: args.message_policy,
          partial_delivery: args.partial_delivery,
          review_policy: args.review_policy,
          minimum_gate_trust: args.minimum_gate_trust,
          execution: args.execution,
        };
        // Explicit recovery opt-in, forwarded only when the caller sets it.
        // The intersection keeps this wiring compilable regardless of whether
        // the autonomy workstream's AutonomyOptions has declared the field.
        const options: AutonomyOptions & { retry_interrupted?: boolean } = {
          request: args.request,
          swarm_id: args.swarm_id,
          init,
          profile_hint: args.profile_hint,
          complexity: args.complexity,
          staffing: args.staffing,
          strict_staffing: args.strict_staffing,
          strict_gates: args.strict_gates,
          max_model_calls: args.max_model_calls,
          max_integration_rounds: args.max_integration_rounds,
          max_lead_rounds: args.max_lead_rounds,
          change_review: args.change_review,
          change_review_passes: args.change_review_passes,
          max_rework_rounds: args.max_rework_rounds,
          human_gate_results: args.human_gate_results,
          notes: automatic.warning ? [automatic.warning] : undefined,
          // Admission-only cancellation: a cancelled MCP request stops queued
          // and future model-call admissions; provider calls already running
          // finish normally (their requests are not aborted).
          abort: extra.signal,
        };
        if (typeof args.retry_interrupted === "boolean") {
          options.retry_interrupted = args.retry_interrupted;
        }
        if (args.background) return withViewer(jobs.enqueue(options, args.job_timeout_ms), true);
        if (args.job_timeout_ms !== undefined) throw new Error("job_timeout_ms requires background=true");
        const token = extra._meta?.progressToken;
        const result = await jobs.foreground(options, token === undefined ? undefined :
          (progress, message) => extra.sendNotification({
            method: "notifications/progress", params: { progressToken: token, progress, message },
          }));
        if (args.result_mode !== "summary") return withViewer(result);
        const { final, ...summary } = result;
        return withViewer({ ...summary, ...finalLink(result.swarm_id, final) });
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.registerTool(
    "swarm_log",
    {
      description: "Page through swarm events including payloads. Pass next_cursor with the same optional event_type filter. Full log including call logs remains at swarm://{id}/log.",
      inputSchema: {
        swarm_id: z.string(),
        cursor: z.number().int().nonnegative().default(0),
        limit: z.number().int().min(1).max(100).default(50),
        event_type: z.string().min(1).optional(),
      },
    },
    async ({ swarm_id, cursor, limit, event_type }) => {
      try {
        return jsonText(coordinator.eventPage(swarm_id, cursor, limit, event_type));
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.registerTool(
    "swarm_job_status",
    {
      description: "Poll a session-local background job. Pass next_cursor as cursor for more event metadata. A completed job may require human input. Check result.status for delivery.",
      inputSchema: {
        job_id: z.string(),
        cursor: z.number().int().nonnegative().optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
    },
    async args => {
      try { return await withViewer(jobs.status(args.job_id, args.cursor, args.limit)); }
      catch (e) { return errorResult(e); }
    }
  );

  server.registerTool(
    "swarm_job_cancel",
    {
      description: "Cancel a queued background job or stop future admissions for a running job. In-flight calls may finish. Idempotent while retained.",
      inputSchema: { job_id: z.string() },
    },
    async args => {
      try { return jsonText(jobs.cancel(args.job_id)); }
      catch (e) { return errorResult(e); }
    }
  );

  server.registerTool(
    "swarm_run_queued",
    {
      description:
        "Execute all queued specialist tasks whose dependencies are now accepted (automatic downstream execution). Requires coordinator.runQueued from the runtime workstream; returns a status summary, never raw swarm state.",
      inputSchema: { swarm_id: z.string() },
    },
    async (args) => {
      try {
        const internals = getCoordinatorInternals(coordinator);
        if (typeof internals.runQueued !== "function") {
          return errorResult(
            "swarm_run_queued is unavailable: coordinator.runQueued(swarm_id) is not implemented in this build yet."
          );
        }
        coordinator.assertManualMutation(args.swarm_id);
        await internals.runQueued(args.swarm_id);
        return jsonText(coordinator.getStatus(args.swarm_id));
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.registerTool(
    "swarm_resume",
    {
      ...panelMeta,
      description:
        "Load a swarm from its checkpoint file. Then continue an autonomous one with swarm_run_autonomous and its swarm_id.",
      inputSchema: {
        checkpoint_path: z.string().describe("Path to the checkpoint JSON (must stay inside the configured checkpoint directory)."),
        review_policy: ReviewPolicySchema,
        minimum_gate_trust: TrustSchema,
        execution: ExecutionSchema.optional().describe("Needed again if the swarm used a workspace. The grants stored in the checkpoint file are never trusted."),
      },
    },
    async (args) => {
      try {
        const internals = getCoordinatorInternals(coordinator);
        if (typeof internals.resumeSwarm !== "function") {
          return errorResult(
            "swarm_resume is unavailable: coordinator.resumeSwarm(checkpoint_path) is not implemented in this build yet."
          );
        }
        const safePath = resolveSafeCheckpointPath(args.checkpoint_path);
        const record = await internals.resumeSwarm(safePath, { execution: args.execution, review_policy: args.review_policy, minimum_gate_trust: args.minimum_gate_trust });
        const locked = coordinator.executionLocked(record);
        return withViewer({
          swarm_id: record.swarm_id,
          phase: record.phase,
          teams: Object.keys(record.teams).length,
          tasks: Object.keys(record.tasks).length,
          has_final: Boolean(record.final),
          checkpoint_path: record.checkpoint_path ?? safePath,
          next_step: locked ?? "Call swarm_run_autonomous with { swarm_id } to continue autonomous execution.",
        });
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  // ---------------------------------------------------------------------------
  // RESOURCES (SWARM_MCP.md §5.3 & §6.3 + worked example)
  // ---------------------------------------------------------------------------

  server.registerResource(
    "profiles",
    "swarm://profiles",
    { description: "All built-in and custom role profiles", mimeType: "application/json" },
    async () => ({
      contents: [{ uri: "swarm://profiles", mimeType: "application/json", text: JSON.stringify(coordinator.profiles.list(), null, 2) }],
    })
  );

  server.registerResource(
    "medieval_knight_example",
    "swarm://examples/medieval_knight",
    { description: "Worked example SwarmPlan for a battle-worn medieval knight showing adaptive team tailoring", mimeType: "application/json" },
    async () => ({
      contents: [{ uri: "swarm://examples/medieval_knight", mimeType: "application/json", text: JSON.stringify(MEDIEVAL_KNIGHT_EXAMPLE, null, 2) }],
    })
  );

  if (viewer) {
    server.registerTool(
      "swarm_watch",
      {
        description: "Show a swarm that another building-blocks process runs, such as one started from a script. Follows its checkpoint file and returns viewer_url. Read-only.",
        inputSchema: { checkpoint_path: z.string().describe("Absolute path of the checkpoint file on this computer") },
        ...panelMeta,
      },
      async ({ checkpoint_path }) => {
        try {
          const run = await watched.add(checkpoint_path, id => coordinator.listSwarms().includes(id));
          return withViewer({ swarm_id: run.swarm_id }, true);
        } catch (e) {
          return errorResult(e);
        }
      }
    );

    server.registerResource(
      "swarm_panel",
      PANEL_URI,
      { description: "Live view of a swarm for chat clients that support MCP Apps", mimeType: PANEL_MIME },
      async () => ({ contents: [{ uri: PANEL_URI, mimeType: PANEL_MIME, text: await readPanel(), _meta: { ui: { prefersBorder: true } } }] })
    );

    server.registerResource(
      "swarm_live",
      new ResourceTemplate("swarm://{id}/live/{since}", { list: undefined }),
      { description: "Compact state for the chat panel. `id` is a swarm or background job. Leaves out the state if its version is still `since`. With `d` before the version, sends only what changed.", mimeType: "application/json" },
      async (uri, vars) => {
        const id = String(vars.id);
        const job = swarms.listSwarms().includes(id) ? undefined : jobs.status(id);
        const swarm = job ? job.swarm_id : id;
        const data = {
          ...(job && { job: job.status, reason: job.failure_reason }),
          ...(swarm && await viewer.panel(swarm, String(vars.since))),
        };
        return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(data) }] };
      }
    );
  }

  server.registerResource(
    "swarm_plan",
    new ResourceTemplate("swarm://{id}/plan", { list: undefined }),
    { description: "Current SwarmPlan for a swarm", mimeType: "application/json" },
    async (uri, vars) => ({
      contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(coordinator.getSwarm(String(vars.id)).blackboard.plan ?? null, null, 2) }],
    })
  );

  server.registerResource(
    "swarm_blackboard",
    new ResourceTemplate("swarm://{id}/blackboard", { list: undefined }),
    { description: "Shared blackboard state (plan, contracts, style guide, decisions, issues, messages)", mimeType: "application/json" },
    async (uri, vars) => ({
      contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(coordinator.getSwarm(String(vars.id)).blackboard, null, 2) }],
    })
  );

  server.registerResource(
    "swarm_contracts",
    new ResourceTemplate("swarm://{id}/contracts", { list: undefined }),
    { description: "All interface contracts for a swarm", mimeType: "application/json" },
    async (uri, vars) => ({
      contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(coordinator.getSwarm(String(vars.id)).blackboard.contracts, null, 2) }],
    })
  );

  server.registerResource(
    "swarm_style_guide",
    new ResourceTemplate("swarm://{id}/style_guide", { list: undefined }),
    { description: "Shared style guide and conventions", mimeType: "application/json" },
    async (uri, vars) => ({
      contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(coordinator.getSwarm(String(vars.id)).blackboard.style_guide, null, 2) }],
    })
  );

  server.registerResource(
    "swarm_decisions",
    new ResourceTemplate("swarm://{id}/decisions", { list: undefined }),
    { description: "Orchestrator decision and rationale log", mimeType: "application/json" },
    async (uri, vars) => ({
      contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(coordinator.getSwarm(String(vars.id)).blackboard.decisions, null, 2) }],
    })
  );

  server.registerResource(
    "swarm_issues",
    new ResourceTemplate("swarm://{id}/issues", { list: undefined }),
    { description: "Open blockers, conflicts, and risks", mimeType: "application/json" },
    async (uri, vars) => ({
      contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(coordinator.getSwarm(String(vars.id)).blackboard.issues, null, 2) }],
    })
  );

  server.registerResource(
    "swarm_team_state",
    new ResourceTemplate("swarm://{id}/teams/{team}/state", { list: undefined }),
    { description: "Team status, roster, and tasks", mimeType: "application/json" },
    async (uri, vars) => {
      const sw = coordinator.getSwarm(String(vars.id));
      const team = sw.teams[String(vars.team)];
      if (!team) throw new Error(`Unknown team "${vars.team}"`);
      return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(team, null, 2) }] };
    }
  );

  server.registerResource(
    "swarm_team_deliverable",
    new ResourceTemplate("swarm://{id}/teams/{team}/deliverable", { list: undefined }),
    { description: "Accepted team deliverable", mimeType: "application/json" },
    async (uri, vars) => {
      const sw = coordinator.getSwarm(String(vars.id));
      const team = sw.teams[String(vars.team)];
      if (!team) throw new Error(`Unknown team "${vars.team}"`);
      return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(team.deliverable ?? null, null, 2) }] };
    }
  );

  server.registerResource(
    "swarm_final",
    new ResourceTemplate("swarm://{id}/final", { list: undefined }),
    { description: "Integrated final deliverable", mimeType: "application/json" },
    async (uri, vars) => ({
      contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(coordinator.getSwarm(String(vars.id)).final ?? null, null, 2) }],
    })
  );

  server.registerResource(
    "swarm_artifact",
    new ResourceTemplate("swarm://{id}/artifacts/{ref}", { list: undefined }),
    { description: "Accepted deliverable by content hash (the hex part of artifact_ref)", mimeType: "application/json" },
    async (uri, vars) => {
      const artifact = findArtifact(coordinator.getSwarm(String(vars.id)), decodeURIComponent(String(vars.ref)));
      if (!artifact) throw new Error(`Unknown artifact "${vars.ref}"`);
      return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(artifact, null, 2) }] };
    }
  );

  server.registerResource(
    "swarm_log",
    new ResourceTemplate("swarm://{id}/log", { list: undefined }),
    { description: "Full event, call, and decision log", mimeType: "application/json" },
    async (uri, vars) => {
      const sw = coordinator.getSwarm(String(vars.id));
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify({ events: sw.events, decisions: sw.blackboard.decisions, call_logs: sw.call_logs, tool_log: sw.tool_log ?? [] }, null, 2),
          },
        ],
      };
    }
  );

  // ---------------------------------------------------------------------------
  // PROMPTS (SWARM_MCP.md §6.4)
  // ---------------------------------------------------------------------------

  server.registerPrompt(
    "swarm_start",
    {
      description: "Guided intake: asks for goal, specialist model, and constraints, then launches swarm_init.",
      argsSchema: {
        goal: z.string().optional().describe("Optional initial project goal"),
      },
    },
    async (args) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              "Start a new `building-blocks` multi-agent swarm using guided intake.",
              'For swarm_run_autonomous, swarm_merge or swarm_terminate, use result_mode: "summary" when you only need status and a final_uri.',
              args.goal ? `Initial goal: ${args.goal}` : "1. Ask the user for their goal / brief if not yet provided.",
              "2. Confirm which model(s) should run specialists (e.g. a single shorthand `specialist_model` or a multi-provider registry with `api_key_env` names only — never raw keys). Orchestrator and team leads default to `host`.",
              "3. Ask whether they want `static` routing (explicit bindings) or `assisted` mode (orchestrator picks from an approved `model_pool` within budget).",
              "4. Confirm any constraints (complexity S/M/L/XL/auto, max_teams, token_budget_total, must_include_teams, must_exclude_teams, or privacy.default_private).",
              "5. Call `swarm_init`, review the returned data disclosure and suggested_plan (or synthesize a custom profile if `meta_prompt` is returned), tailor teams so enough teams and subagents are staffed, submit via `swarm_plan`, and spawn teams via `swarm_spawn_team`.",
            ].join("\n"),
          },
        },
      ],
    })
  );

  server.registerPrompt(
    "swarm_review_all",
    {
      description: "Orchestrator's final gate checklist before delivering swarm://{id}/final.",
      argsSchema: {
        swarm_id: z.string().describe("Swarm ID to inspect and review"),
      },
    },
    async (args) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `Run the Orchestrator final quality gate for swarm "${args.swarm_id}".`,
              `1. Read \`swarm_status\` and \`swarm://${args.swarm_id}/blackboard\`.`,
              "2. Verify every planned team has accepted deliverables and complies with every interface contract.",
              "3. Check `swarm_log` for any `fallback_taken` or `degraded_review` flags where a review ran on a weaker model; double-check those deliverables.",
              "4. Check every acceptance gate from the `SwarmPlan` point by point (PASS/FAIL + evidence).",
              "5. If any gate fails, dispatch targeted rework to the owning team. Otherwise call `swarm_merge` with explicit `gate_results` and present the integrated deliverable. Use result_mode=summary for a link only.",
            ].join("\n"),
          },
        },
      ],
    })
  );

  server.registerPrompt(
    "swarm_postmortem",
    {
      description: "Summarize what worked, what failed, fallbacks taken, and token/cost usage by tier.",
      argsSchema: {
        swarm_id: z.string().describe("Swarm ID to summarize"),
      },
    },
    async (args) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `Produce a concise postmortem for swarm "${args.swarm_id}".`,
              `Inspect \`swarm_status\` and \`swarm://${args.swarm_id}/log\`, then report:`,
              "1. Team topology & staffing adaptations (what was added, dropped, split, or merged).",
              "2. Token and cost-unit usage broken down by tier, team, and model alias.",
              "3. Fallbacks taken, retries, output repairs, and any degraded reviews.",
              "4. Contract changes, blockers, and review-round escalations.",
              "5. Concrete recommendations for bindings, contracts, or profile updates on the next run.",
            ].join("\n"),
          },
        },
      ],
    })
  );

  offerTools(server, opts.tools ?? "all");
  return { server, coordinator, jobs };
}
