import { approvalCommand } from "../src/approval-cli.js";
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { GateResult } from "../src/types.js";

export async function testSigner() {
  const key = path.join(process.env.BUILDING_BLOCKS_CHECKPOINT_DIR!, randomUUID());
  const pass = randomUUID();
  const init = async () => {
    let line = "";
    await approvalCommand(["approver", "init", "--key", key], async () => pass, s => line = s);
    return line.slice(line.indexOf("=") + 1);
  };
  const config = await init();
  return { config, init, async sign(file: string, choice = "approve", password = pass): Promise<GateResult> {
    let last = "";
    await approvalCommand(["approve", file, "--key", key], async (_, hidden) => hidden ? password : choice, s => last = s);
    return JSON.parse(last);
  } };
}
