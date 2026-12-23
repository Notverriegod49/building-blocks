import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { it, type TestContext } from "node:test";
import { callTool, WORKSPACE_TOOLS } from "../src/tools/specialist-tools.js";
import { sha256, Workspace } from "../src/tools/workspace.js";
import type { SwarmRecord } from "../src/types.js";

function setup(t: TestContext, content: string | Buffer) {
  const root = fs.mkdtempSync(path.join(tmpdir(), "bb-edit-")), file = path.join(root, "a.ts");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(file, content);
  const ws = new Workspace(root, {});
  const write = (input: Record<string, unknown>) => callTool({} as SwarmRecord, { defs: Object.values(WORKSPACE_TOOLS), required: true, refs: new Set(), granted: new Set(["fs_write"]) },
    () => ws, "fs_write", { path: "a.ts", ...input }, new AbortController().signal);
  return { root, write, read: () => fs.readFileSync(file, "utf8") };
}

it("applies exact edits in order and keeps the rest of the file, with its line endings", async t => {
  const { write, read } = setup(t, "one\r\ntwo\r\nthree $& ü");
  const { result, mutated } = await write({ edits: [{ find: "one\ntwo", replace: "1\n2\n$&" }, { find: "2\n", replace: "" }] });
  assert.equal(read(), "1\r\n$&\r\nthree $& ü");
  assert.deepEqual([result.sha256, result.created, mutated], [sha256(read()), false, true]);
  await write({ edits: [{ find: "three", replace: "3" }], expected_sha256: String(result.sha256) });
  assert.equal(read(), "1\r\n$&\r\n3 $& ü");
});

it("changes nothing unless every edit fits exactly one place", async t => {
  const text = "const a = 1;\nconst b = 1;\n";
  const { write, read } = setup(t, text);
  const good = { find: "const a", replace: "let a" };
  for (const [input, error] of [
    [{ edits: [good, { find: "= 1;", replace: "= 2;" }] }, /edits\[1\].*several places/],
    [{ edits: [good, { find: "const c", replace: "" }] }, /edits\[1\].*is not in/],
    [{ edits: [good, { find: "", replace: "x" }] }, /can't be empty/],
    [{ edits: [good, null] }, /needs find and replace/],
    [{ edits: [] }, /1 to 100/], [{ edits: "x" }, /1 to 100/],
    [{ edits: [good], content: "x" }, /either edits or content/], [{}, /either edits or content/],
    [{ edits: [good], expected_sha256: "0" }, /changed since/],
    [{ edits: [good], path: "none.ts" }, /does not exist/], [{ edits: [good], path: "../a.ts" }, /./], [{ edits: [good], path: "." }, /not a file/],
  ] as [Record<string, unknown>, RegExp][]) await assert.rejects(write(input), error, JSON.stringify(input));
  assert.equal(read(), text);
  const bytes = setup(t, Buffer.from([0x61, 0xff, 0x62]));
  await assert.rejects(bytes.write({ edits: [{ find: "a", replace: "c" }] }), /UTF-8/);
});
