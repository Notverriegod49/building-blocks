import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage, RequestId } from "@modelcontextprotocol/sdk/types.js";
import { createBuildingBlocksServer } from "../server.js";
import { AdapterRegistry } from "../adapters/base.js";
import { toolSet } from "../tool-list.js";
import { InheritAdapter } from "../adapters/inherit.js";

export interface Outbound {
  message: JSONRPCMessage;
  relatedRequestId?: RequestId;
}

// Only client-side sampling is available over HTTP. No provider credential,
// tenant token or client-supplied HTTP endpoint ever enters a provider adapter.
const adapters = new AdapterRegistry();
const inherit = new InheritAdapter();
adapters.register(inherit);
const runtime = createBuildingBlocksServer({ adapters, requireUserMessages: true, tools: toolSet() });
const protocol = runtime.server.server;
inherit.setBridge({
  supportsSampling: () => !!protocol.getClientCapabilities()?.sampling,
  async createMessage(params) {
    const result = await protocol.createMessage(params);
    return { ...result, content: result.content as { type: string; text?: string } };
  },
});

// Allow a single plain filename. Subdirectories, alternate streams, device names
// and symbolic links are outside the HTTP checkpoint contract.
function allowedCheckpoint(file: unknown) {
  if (typeof file !== "string" || !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,120}\.json$/i.test(file) ||
      /^(con|prn|aux|nul|com[0-9]|lpt[0-9])\./i.test(file)) return false;
  try {
    const stat = lstatSync(join(process.env.BUILDING_BLOCKS_CHECKPOINT_DIR!, file), { throwIfNoEntry: false });
    return !stat || (stat.isFile() && stat.nlink === 1);
  } catch { return false; }
}

const transport: Transport = {
  async start() {
    process.on("message", (message: JSONRPCMessage) => {
      if ("method" in message && message.method === "tools/call" && "id" in message) {
        const args = message.params?.arguments as Record<string, unknown> | undefined;
        if (args?.checkpoint_path !== undefined && !allowedCheckpoint(args.checkpoint_path)) {
          const text = JSON.stringify({ error: "HTTP checkpoints require a plain .json filename" });
          void transport.send({ jsonrpc: "2.0", id: message.id,
            result: { isError: true, content: [{ type: "text", text }] } }).catch(() => process.exit(1));
          return;
        }
      }
      transport.onmessage?.(message);
    });
  },
  async close() {
    transport.onclose?.();
  },
  send(message, opts) {
    return new Promise<void>((resolve, reject) => {
      if (!process.connected || !process.send) return reject(new Error("Gateway disconnected"));
      process.send({ message, relatedRequestId: opts?.relatedRequestId } satisfies Outbound,
        (err: Error | null) => err ? reject(err) : resolve());
    });
  },
};

process.once("disconnect", () => {
  void Promise.resolve(runtime.jobs.close()).finally(() => process.exit(0));
});
await runtime.server.connect(transport);
