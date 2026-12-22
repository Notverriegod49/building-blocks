import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

/** Drive the real stdio entrypoint with newline-delimited JSON-RPC messages. */
async function stdioSession(child: ChildProcessWithoutNullStreams): Promise<{
  request: (method: string, params: Record<string, unknown>) => Promise<JsonRpcResponse>;
  notify: (method: string, params: Record<string, unknown>) => void;
  close: () => void;
}> {
  let nextId = 1;
  const pending = new Map<number, { resolve: (r: JsonRpcResponse) => void; reject: (e: Error) => void }>();
  let buffer = "";
  const stderr: string[] = [];

  child.stderr.on("data", (chunk) => stderr.push(String(chunk)));
  child.stdout.on("data", (chunk) => {
    buffer += String(chunk);
    let idx: number;
    while ((idx = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      let msg: JsonRpcResponse;
      try {
        msg = JSON.parse(line) as JsonRpcResponse;
      } catch {
        continue;
      }
      const waiter = pending.get(msg.id);
      if (waiter) {
        pending.delete(msg.id);
        waiter.resolve(msg);
      }
    }
  });

  const timeout = setTimeout(() => {
    for (const waiter of pending.values()) {
      waiter.reject(new Error(`stdio request timed out. stderr: ${stderr.join("")}`));
    }
    pending.clear();
    child.kill();
  }, 30000);

  return {
    request: (method, params) =>
      new Promise<JsonRpcResponse>((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      }),
    notify: (method, params) => {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
    },
    close: () => {
      clearTimeout(timeout);
      child.stdin.end();
      child.kill();
    },
  };
}

async function assertInitializeAndTools(child: ChildProcessWithoutNullStreams): Promise<void> {
  const session = await stdioSession(child);
  try {
    const init = await session.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "stdio-autonomy-test", version: "1.0.0" },
    });
    assert.ok(init.result, `initialize failed: ${JSON.stringify(init.error)}`);
    const serverInfo = init.result.serverInfo as { name: string };
    assert.equal(serverInfo.name, "building-blocks");
    assert.ok(init.result.capabilities, "server advertises capabilities");

    session.notify("notifications/initialized", {});
    const tools = await session.request("tools/list", {});
    assert.ok(tools.result, `tools/list failed: ${JSON.stringify(tools.error)}`);
    const names = (tools.result.tools as Array<{ name: string }>).map((t) => t.name);
    for (const expected of ["swarm_run_autonomous", "swarm_run_queued", "swarm_resume", "swarm_log", "swarm_job_status", "swarm_job_cancel"]) {
      assert.ok(names.includes(expected), `stdio server missing tool ${expected}`);
    }
    assert.equal(names.length, 22);

    // Graceful errors, never crashes: unknown swarm and unavailable coordinator methods.
    const queued = await session.request("tools/call", { name: "swarm_run_queued", arguments: { swarm_id: "sw_missing" } });
    assert.ok(queued.result, "tools/call must return a result envelope");
    assert.equal((queued.result as { isError?: boolean }).isError, true);
    const resume = await session.request("tools/call", { name: "swarm_resume", arguments: { checkpoint_path: "missing.json" } });
    assert.equal((resume.result as { isError?: boolean }).isError, true);
    const badRun = await session.request("tools/call", { name: "swarm_run_autonomous", arguments: {} });
    assert.equal((badRun.result as { isError?: boolean }).isError, true);
  } finally {
    session.close();
  }
}

describe("Stdio entrypoint (MCP initialize)", () => {
  it("src/index.ts via tsx responds to initialize and exposes the autonomous tools", async () => {
    const tsxCli = path.join(REPO_ROOT, "node_modules", "tsx", "dist", "cli.mjs");
    assert.ok(fs.existsSync(tsxCli), "tsx CLI must be installed");
    const child = spawn(process.execPath, [tsxCli, path.join(REPO_ROOT, "src", "index.ts")], {
      cwd: REPO_ROOT,
      stdio: ["pipe", "pipe", "pipe"],
    });
    await assertInitializeAndTools(child);
  });

  it("compiled dist/index.js responds to initialize when built", async (t) => {
    const distEntry = path.join(REPO_ROOT, "dist", "index.js");
    if (!fs.existsSync(distEntry)) {
      t.skip("dist/index.js not built; run npm run build first");
      return;
    }
    const child = spawn(process.execPath, [distEntry], { cwd: REPO_ROOT, stdio: ["pipe", "pipe", "pipe"] });
    await assertInitializeAndTools(child);
  });
});
