import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Servers started by tests must not open a browser.
process.env.BUILDING_BLOCKS_VIEWER ??= "off";

// Autonomous runs checkpoint by default. Keep test runs out of the repository.
if (!process.env.BUILDING_BLOCKS_CHECKPOINT_DIR) {
  const dir = mkdtempSync(join(tmpdir(), "building-blocks-tests-"));
  process.env.BUILDING_BLOCKS_CHECKPOINT_DIR = dir;
  process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
}
