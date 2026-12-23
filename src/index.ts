#!/usr/bin/env node
import type { LocalAgentConfig } from "./adapters/local-agent.js";
import type { Credential } from "./adapters/policy.js";
import fs from "node:fs";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createBuildingBlocksServer } from "./server.js";
import { validateApiKeyEnvName, validateBaseUrl, validateSafeIdentifier } from "./security.js";
import type { ModelEntry, RoleProfile } from "./types.js";
import type { ExecutionConfig } from "./tools/workspace.js";
import type { SwarmDefaults } from "./swarm/coordinator.js";
import { toolSet } from "./tool-list.js";
import { viewerMode } from "./viewer/live.js";

function loadConfigFile(): {
  credentials?: Credential[];
  models?: Record<string, ModelEntry>;
  profiles?: RoleProfile[];
  execution?: ExecutionConfig;
  defaults?: SwarmDefaults;
  local_agents?: LocalAgentConfig;
} {
  const idx = process.argv.indexOf("--config");
  const configPath = idx !== -1 ? process.argv[idx + 1] : process.env.BUILDING_BLOCKS_CONFIG;
  if (!configPath) return {};
  const raw = fs.readFileSync(configPath, "utf-8");
  const parsed = JSON.parse(raw) as { credentials?: Credential[]; swarm?: { models?: Record<string, ModelEntry> }; models?: Record<string, ModelEntry>; profiles?: RoleProfile[]; execution?: ExecutionConfig; defaults?: SwarmDefaults; local_agents?: LocalAgentConfig };
  const models = parsed.swarm?.models ?? parsed.models;
  if (models) {
    for (const [alias, entry] of Object.entries(models)) {
      const idErr = validateSafeIdentifier(alias, "Model alias");
      if (idErr) throw new Error(`Config error: ${idErr}`);
      const envErr = validateApiKeyEnvName(entry.api_key_env);
      if (envErr) throw new Error(`Config error for model "${alias}": ${envErr}`);
      const urlErr = validateBaseUrl(entry.base_url);
      if (urlErr) throw new Error(`Config error for model "${alias}": ${urlErr}`);
    }
  }
  const bindings = parsed.defaults?.model_bindings;
  if (bindings) {
    if (!bindings.tiers?.specialist) throw new Error("Config error: defaults.model_bindings needs tiers.specialist.");
    const aliases = [...Object.values(bindings.tiers), ...Object.values(bindings.roles ?? {}), ...Object.values(bindings.teams ?? {}).flatMap((t) => Object.values(t))];
    for (const alias of aliases) {
      if (alias && alias !== "host" && !Object.hasOwn(models ?? {}, alias)) throw new Error(`Config error: defaults.model_bindings names "${alias}", which isn't in models.`);
    }
  }
  return {
    defaults: parsed.defaults,
    models,
    credentials: parsed.credentials,
    profiles: parsed.profiles,
    execution: parsed.execution,
    local_agents: parsed.local_agents,
  };
}

async function main() {
  if (["approve", "approver"].includes(process.argv[2])) {
    const { approvalCommand, terminalText } = await import("./approval-cli.js");
    try { await approvalCommand(process.argv.slice(2)); }
    catch (error) {
      console.error("Approval command failed", terminalText((error as Error).message));
      process.exitCode = 1;
    }
    return;
  }
  if (process.argv.includes("--http")) {
    const { runGateway } = await import("./gateway/http.js");
    return runGateway();
  }
  const cfg = loadConfigFile();
  const { server, coordinator } = createBuildingBlocksServer({
    credentials: cfg.credentials,
    initialModels: cfg.models,
    execution: cfg.execution,
    localAgents: cfg.local_agents,
    viewer: { mode: viewerMode() },
    tools: toolSet(),
    defaults: cfg.defaults,
  });

  if (cfg.profiles) {
    for (const p of cfg.profiles) {
      coordinator.profiles.register(p);
    }
  }

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("building-blocks MCP server running on stdio");
}

main().catch((err) => {
  console.error("Fatal error starting building-blocks MCP server:", err);
  process.exit(1);
});
