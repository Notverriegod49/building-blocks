import { describe, it, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { projectMap, terms } from "../src/swarm/project-map.js";
import { Workspace } from "../src/tools/workspace.js";

function project(t: TestContext, files: Record<string, string>) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(tmpdir(), "project-map-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  }
  return new Workspace(root, {});
}

describe("project map", () => {
  it("splits names into words", () => {
    assert.deepEqual([...terms("parseSkus, MAX_ITEMS of a bus")], ["parse", "sku", "max", "item", "bus"]);
  });

  it("lists files by folder and shows the code closest to the topic", t => {
    const ws = project(t, {
      "README.md": "hi", "src/payments.ts": "import x from 'y';\r\nexport function charge(cents: number) {}\nexport interface Card {\n  token: string;\n}\n",
      "src/catalog.ts": "export function findProduct() {}\n", "src/totals.ts": "export const refundPayment = 1;\n",
      "dist/payments.js": "export function charge() {}", "node_modules/pay/index.js": "x", ".env": "KEY=1", ".git/config": "x",
    });
    const map = projectMap(ws, "Handle payments", 3000, 3000);
    assert.deepEqual(map.files, { src: ["catalog.ts", "payments.ts", "totals.ts"], ".": ["README.md"] });
    assert.deepEqual(map.code, {
      "src/payments.ts": ["2: export function charge(cents: number) {}", "3: export interface Card {\n  token: string;\n}"],
      "src/totals.ts": ["1: export const refundPayment = 1;"],
    });
    assert.equal(projectMap(ws, "Handle payments", 3000).code, undefined);
  });

  it("puts code before the tests that cover it", t => {
    const ws = project(t, { "tests/limit.test.ts": "export const limitTests = 1;", "src/limit.ts": "export const max = 1;" });
    assert.deepEqual(Object.keys(projectMap(ws, "Limit messages, with tests", 3000, 3000).code!), ["src/limit.ts", "tests/limit.test.ts"]);
  });

  it("stays within its size and says what it left out, keeping relevant files", t => {
    const files: Record<string, string> = { "zz/billing.ts": "export function invoice() {}\n" };
    for (let d = 0; d < 40; d++) for (let i = 0; i < 25; i++) files[`area${d}/module-number-${i}.ts`] = `export function step${i}() {}\n`;
    const map = projectMap(project(t, files), "Fix billing and step functions", 3000, 2000);
    assert.ok(JSON.stringify(map.files).length <= 3000, String(JSON.stringify(map.files).length));
    assert.ok(JSON.stringify(map.code).length <= 2000);
    assert.equal(Object.keys(map.files)[0], "zz");
    assert.equal(Object.keys(map.code!)[0], "zz/billing.ts");
    const listed = Object.keys(map.files).length;
    assert.equal(listed + map.other_folders!.length, 41);
    assert.match(map.other_folders![0], /^area\d+ \(25\)$/);
    const partial = Object.values(map.files).find(names => names.at(-1)!.startsWith("+"));
    if (partial) assert.match(partial.at(-1)!, /^\+\d+ more$/);

    for (let d = 0; d < 200; d++) files[`very-long-folder-name-${d}/a.ts`] = "";
    const wide = projectMap(project(t, files), "billing", 3000).other_folders!;
    assert.ok(wide.join("").length < 650);
    assert.match(wide.at(-1)!, /^\+\d+ more$/);
  });

  it("lists one huge folder in part, skips large and binary files, and removes secrets", t => {
    const files: Record<string, string> = {
      "big.ts": "export const big = 1;\n" + "x".repeat(300_000), "binary.ts": "export const binary = 1;\0",
      "keys.ts": 'export const key = "sk-ant-api03-' + "a".repeat(40) + '";\n',
    };
    for (let i = 0; i < 500; i++) files[`flat/file${i}.txt`] = "";
    const map = projectMap(project(t, files), "big binary key", 3000, 3000);
    assert.match(map.files.flat.at(-1)!, /^\+\d+ more$/);
    assert.equal(map.files.flat.length - 1 + Number(/\d+/.exec(map.files.flat.at(-1)!)![0]), 500);
    assert.deepEqual(Object.keys(map.code!), ["keys.ts"]);
    assert.doesNotMatch(JSON.stringify(map), /aaaaaaaa/);
  });

  it("stops at the file limit, nearest folders first", t => {
    const ws = project(t, { "a/b/deep.ts": "", "top.ts": "", "a/mid.ts": "" });
    assert.deepEqual(ws.files(2, new Set()), { files: ["top.ts", "a/mid.ts"], truncated: true });
    assert.deepEqual(ws.files(9, new Set(["b"])), { files: ["top.ts", "a/mid.ts"], truncated: false });
  });
});
