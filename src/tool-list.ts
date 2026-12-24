import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ListToolsRequestSchema, type ListToolsResult, type Tool } from "@modelcontextprotocol/sdk/types.js";

/** Which tools the server offers. "autonomous" is enough for one-request runs and hides the tools for driving a swarm by hand. */
export type ToolSet = "all" | "autonomous";

const AUTONOMOUS = new Set([
  "swarm_run_autonomous", "swarm_job_status", "swarm_job_cancel", "swarm_resume", "swarm_status",
  "swarm_log", "swarm_terminate", "swarm_watch", "swarm_list_models", "swarm_register_model", "swarm_list_profiles",
]);

export function toolSet(value = process.env.BUILDING_BLOCKS_TOOLS): ToolSet {
  const name = value?.trim().toLowerCase();
  if (!name || name === "all") return "all";
  if (name === "autonomous") return "autonomous";
  throw new Error('BUILDING_BLOCKS_TOOLS must be "all" or "autonomous".');
}

const CHECK = '{"type":"command","command":"<configured name>"}, optionally with report {path, format: "junit"|"json", min_passed, max_failures?, max_skipped?} with whole counts from 0, or {"type":"file","path":"...","contains"?: non-empty text,"json"?: true|false}';

/** Property names can match schema keywords, so only a schema's own keywords are dropped. */
function lean(schema: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    // Limits every JSON number has, and the closed or open object notes that calls are checked for anyway.
    if (key === "$schema" || (key === "maximum" && value === Number.MAX_SAFE_INTEGER) || (key === "minimum" && value === Number.MIN_SAFE_INTEGER)) continue;
    if (key === "propertyNames" || (key === "additionalProperties" && (value === false || isEmpty(value)))) continue;
    if (key === "properties") {
      out[key] = Object.fromEntries(Object.entries(value as Record<string, Record<string, unknown>>).map(([name, child]) =>
        [name, name === "check" && child.oneOf ? { type: "object", description: CHECK } : lean(child)]));
    } else if (key === "items" || key === "additionalProperties") {
      out[key] = isSchema(value) ? lean(value) : value;
    } else if (key === "anyOf" || key === "oneOf" || key === "allOf") {
      out[key] = (value as Record<string, unknown>[]).map(lean);
    } else out[key] = value;
  }
  return out;
}
const isSchema = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isEmpty = (value: unknown) => isSchema(value) && !Object.keys(value).length;

/**
 * The host pays for every tool definition before a swarm starts, so list them
 * without what a model can't use. Calls are still checked against the full schemas.
 */
export function leanTool(tool: Tool): Tool {
  return { ...tool, inputSchema: lean(tool.inputSchema) as Tool["inputSchema"] };
}

/** Call after every tool is registered. */
export function offerTools(server: McpServer, set: ToolSet): void {
  // The SDK builds the list itself and has no option to change it, so wrap its handler.
  const handlers = (server.server as unknown as { _requestHandlers?: Map<string, (request: unknown, extra: unknown) => Promise<ListToolsResult>> })._requestHandlers;
  const list = handlers?.get("tools/list");
  if (!list) return;
  server.server.setRequestHandler(ListToolsRequestSchema, async (request, extra) => {
    const result = await list(request, extra);
    return { ...result, tools: result.tools.filter((tool) => set === "all" || AUTONOMOUS.has(tool.name)).map(leanTool) };
  });
}
