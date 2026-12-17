#!/usr/bin/env node
import fs from "node:fs";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createBuildingBlocksServer } from "./server.js";
import type { ModelEntry, RoleProfile } from "./types.js";

function loadConfigFile(): {
  models?: Record<string, ModelEntry>;
  profiles?: RoleProfile[];
} {
  const idx = process.argv.indexOf("--config");
  const configPath = idx !== -1 ? process.argv[idx + 1] : (process.env.BUILDING_BLOCKS_MCP_CONFIG ?? process.env.BUILDING_BLOCKS_CONFIG);
  if (!configPath) return {};
  const raw = fs.readFileSync(configPath, "utf-8");
  const parsed = JSON.parse(raw) as { swarm?: { models?: Record<string, ModelEntry> }; models?: Record<string, ModelEntry>; profiles?: RoleProfile[] };
  return {
    models: parsed.swarm?.models ?? parsed.models,
    profiles: parsed.profiles,
  };
}

async function main() {
  const cfg = loadConfigFile();
  const { server, coordinator } = createBuildingBlocksServer({
    initialModels: cfg.models,
  });

  if (cfg.profiles) {
    for (const p of cfg.profiles) {
      coordinator.profiles.register(p);
    }
  }

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("Building-Blocks-MCP server running on stdio");
}

main().catch((err) => {
  console.error("Fatal error starting Building-Blocks-MCP server:", err);
  process.exit(1);
});
