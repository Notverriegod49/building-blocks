import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { createDefaultAdapterRegistry, type AdapterRegistry, type McpSamplingBridge } from "./adapters/index.js";
import { MEDIEVAL_KNIGHT_EXAMPLE } from "./profiles/examples.js";
import { ProfileRegistry } from "./profiles/registry.js";
import { SwarmCoordinator } from "./swarm/coordinator.js";
import type { ModelEntry, RoleProfile, SwarmPlan } from "./types.js";

function jsonText(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

function errorResult(err: unknown) {
  const msg = err instanceof Error ? err.message : String(err);
  return { isError: true, content: [{ type: "text" as const, text: JSON.stringify({ error: msg }, null, 2) }] };
}

const ModelEntrySchema = z.object({
  provider: z.string(),
  model: z.string().optional(),
  api_key_env: z.string().nullable().optional(),
  base_url: z.string().optional(),
  params: z
    .object({
      temperature: z.number().optional(),
      max_tokens: z.number().int().positive().optional(),
      top_p: z.number().optional(),
      stop: z.array(z.string()).optional(),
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

export interface CreateServerOptions {
  adapters?: AdapterRegistry;
  profiles?: ProfileRegistry;
  initialModels?: Record<string, ModelEntry>;
  samplingBridge?: McpSamplingBridge;
}

export function createBuildingBlocksServer(opts: CreateServerOptions = {}): {
  server: McpServer;
  coordinator: SwarmCoordinator;
} {
  const server = new McpServer(
    { name: "building-blocks", version: "1.0.0" },
    { capabilities: { tools: {}, resources: {}, prompts: {}, logging: {} } }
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
    opts.samplingBridge ?? defaultBridge
  );
  const adapters = opts.adapters ?? defaultRegistry;
  const coordinator = new SwarmCoordinator({
    adapters,
    inheritAdapter,
    profiles: opts.profiles,
    initialModels: opts.initialModels,
  });

  // ---------------------------------------------------------------------------
  // TOOLS (15 core tools matching SWARM_MCP.md §6.1)
  // ---------------------------------------------------------------------------

  server.registerTool(
    "swarm_init",
    {
      description:
        "Initialize a new role-adaptive multi-agent swarm. Classifies the request, validates the 7-point model routing checklist, returns provider data disclosure, the layered orchestrator prompt, and a well-staffed suggested SwarmPlan (or the unknown-domain meta-prompt).",
      inputSchema: {
        request: z.string().min(1).describe("What the user wants built or solved"),
        profile_hint: z.string().optional().describe("Optional profile_id (e.g. 3d_character, software_project, custom); otherwise auto-classified"),
        complexity: z.enum(["S", "M", "L", "XL", "auto"]).default("auto"),
        specialist_model: z
          .object({
            provider: z.string(),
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
          .describe("Shorthand: one model for all specialists. Expanded into models + tiers.specialist."),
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
        budgets: z.record(z.string(), z.unknown()).optional(),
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
        reference_material: z.array(z.string()).optional(),
        skip_validation_pings: z.boolean().optional().describe("Skip adapter validate() checks during init (useful for offline planning)"),
        checkpoint_path: z.string().optional().describe("Optional JSON file path to checkpoint swarm state after each phase"),
      },
    },
    async (args) => {
      try {
        if (!args.specialist_model && !(args.models && args.model_bindings)) {
          return errorResult("swarm_init requires either `specialist_model` (shorthand) or both `models` and `model_bindings`.");
        }
        const res = await coordinator.initSwarm(args as Parameters<SwarmCoordinator["initSwarm"]>[0]);
        return jsonText(res);
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.registerTool(
    "swarm_plan",
    {
      description:
        "Submit and validate a SwarmPlan (teams, specialist counts, interface contracts, integration order, gates, style guide). Validates assisted-mode model pool membership, budget ceiling, constraints, and staffing adequacy.",
      inputSchema: {
        plan: z.object({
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
            })
          ),
          contracts: z.array(z.record(z.string(), z.unknown())).default([]),
          integration_order: z.array(z.string()),
          gates: z.array(z.record(z.string(), z.unknown())).default([]),
          style_guide: z.record(z.string(), z.unknown()).default({}),
          adaptation_notes: z.array(z.string()).optional(),
        }),
        strict_staffing: z.boolean().optional().describe("If true, reject plans below the profile's recommended minimum team/specialist count"),
      },
    },
    async (args) => {
      try {
        const res = coordinator.submitPlan(args.plan as unknown as SwarmPlan, { strict_staffing: args.strict_staffing });
        return jsonText(res);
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
        "Assign a narrow, well-scoped task to a specialist subagent. Resolves model via precedence (task > role > team > tier > global), checks capabilities/privacy/budget, executes via the call pipeline (unless execute=false), and validates the strict JSON response envelope.",
      inputSchema: {
        swarm_id: z.string(),
        team_id: z.string(),
        specialist_role: z.string(),
        agent_id: z.string().optional(),
        execute: z.boolean().default(true).describe("Execute immediately via provider adapter (true) or only enqueue and return assembled prompt (false)"),
        task: z.object({
          objective: z.string().min(1),
          inputs: z.record(z.string(), z.unknown()).optional(),
          constraints: z.array(z.string()).optional(),
          output_spec: z.string().min(1),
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
        const record = await coordinator.dispatchTask(args as Parameters<SwarmCoordinator["dispatchTask"]>[0]);
        return jsonText(record);
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.registerTool(
    "swarm_status",
    {
      description: "Get live swarm status: phase, teams, task counts, open issues, per-alias/team/tier token & cost budgets, and fallbacks taken.",
      inputSchema: { swarm_id: z.string() },
    },
    async (args) => {
      try {
        return jsonText(coordinator.getStatus(args.swarm_id));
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
        return jsonText(await coordinator.reviewTask(args));
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.registerTool(
    "swarm_message",
    {
      description:
        "Send a message along an allowed swarm channel (mechanically enforced: specialists -> lead only; leads -> specialists, orchestrator, and contract-paired leads only). Logged to the blackboard with secret redaction.",
      inputSchema: {
        swarm_id: z.string(),
        from: z.string(),
        to: z.string(),
        body: z.string(),
        subject: z.string().optional(),
        contract_id: z.string().optional(),
      },
    },
    async (args) => {
      try {
        return jsonText(coordinator.sendMessage(args));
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
      description: "Integrate accepted team deliverables in integration_order, evaluate final gates, assemble the FinalDeliverable, and publish it to swarm://{id}/final.",
      inputSchema: {
        swarm_id: z.string(),
        summary: z.string().optional(),
        gate_results: z
          .array(z.object({ gate_id: z.string(), passed: z.boolean(), notes: z.string().optional() }))
          .optional(),
        handoff_notes: z.record(z.string(), z.string()).optional(),
      },
    },
    async (args) => {
      try {
        return jsonText(coordinator.mergeSwarm(args));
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
        return jsonText(coordinator.profiles.register(args.profile as unknown as RoleProfile));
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
      description: "Stop a swarm and return partial integrated results.",
      inputSchema: {
        swarm_id: z.string(),
        reason: z.string().optional(),
      },
    },
    async (args) => {
      try {
        return jsonText(coordinator.terminateSwarm(args.swarm_id, args.reason));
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
            text: JSON.stringify({ events: sw.events, decisions: sw.blackboard.decisions, call_logs: sw.call_logs }, null, 2),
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
              "5. If any gate fails, dispatch targeted rework to the owning team. Otherwise call `swarm_merge` with explicit `gate_results` and present the integrated deliverable.",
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

  return { server, coordinator };
}
