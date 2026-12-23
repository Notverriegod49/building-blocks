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

  it("puts a team's own files first, then what they import, and leaves out other teams' code", async t => {
    const ws = project(t, {
      "src/orders/create.ts": 'import { query } from "../db.js";\nexport function create() {}\n',
      "src/users/create.ts": 'import { query } from "../db.js";\nexport function create() {}\n',
      "src/db.ts": "export function query() {}\n", "src/unrelated.ts": "export function other() {}\n",
      "app/jobs/run.py": "from app.store import save\nfrom .clock import now\ndef run(): pass\n", "app/store.py": "def save(): pass\n", "app/jobs/clock.py": "def now(): pass\n",
    });
    const map = await projectMap(ws, "Migrate the create handlers of orders and users", 3000, 3000, { mine: ["./src/orders/**"], others: ["src/users/", "reviews"] });
    assert.deepEqual(Object.keys(map.code!), ["src/orders/create.ts", "src/db.ts"]);
    assert.deepEqual([map.files["src/users"], map.other_folders], [undefined, ["src/users (1)"]]);
    const jobs = await projectMap(ws, "Run jobs", 3000, 3000, { mine: ["app/jobs/run.py"], others: [] });
    assert.deepEqual(Object.keys(jobs.code!).slice(0, 3).sort(), ["app/jobs/clock.py", "app/jobs/run.py", "app/store.py"]);
  });

  it("lists files by folder and shows the code closest to the topic", async t => {
    const ws = project(t, {
      "README.md": "hi", "src/payments.ts": "import x from 'y';\r\nexport function charge(cents: number) {}\nexport interface Card {\n  token: string;\n}\n",
      "src/catalog.ts": "export function findProduct() {}\n", "src/totals.ts": "export const refundPayment = 1;\n",
      "dist/payments.js": "export function charge() {}", "node_modules/pay/index.js": "x", ".env": "KEY=1", ".git/config": "x",
    });
    const map = await projectMap(ws, "Handle payments", 3000, 3000);
    assert.deepEqual(map.files, { src: ["catalog.ts", "payments.ts", "totals.ts"], ".": ["README.md"] });
    assert.deepEqual(map.code, {
      "src/payments.ts": ["2: export function charge(cents: number) {}", "3: export interface Card {\n  token: string;\n}"],
      "src/totals.ts": ["1: export const refundPayment = 1;"],
    });
    assert.equal((await projectMap(ws, "Handle payments", 3000)).code, undefined);
  });

  it("puts code before the tests that cover it", async t => {
    const ws = project(t, { "tests/limit.test.ts": "export const limitTests = 1;", "src/limit.ts": "export const max = 1;" });
    assert.deepEqual(Object.keys((await projectMap(ws, "Limit messages, with tests", 3000, 3000)).code!), ["src/limit.ts", "tests/limit.test.ts"]);
  });

  it("stays within its size and says what it left out, keeping relevant files", async t => {
    const files: Record<string, string> = { "zz/billing.ts": "export function invoice() {}\n" };
    for (let d = 0; d < 40; d++) for (let i = 0; i < 25; i++) files[`area${d}/module-number-${i}.ts`] = `export function step${i}() {}\n`;
    const map = await projectMap(project(t, files), "Fix billing and step functions", 3000, 2000);
    assert.ok(JSON.stringify(map.files).length <= 3000, String(JSON.stringify(map.files).length));
    assert.ok(JSON.stringify(map.code).length <= 2000);
    assert.equal(Object.keys(map.files)[0], "zz");
    assert.equal(Object.keys(map.code!)[0], "zz/billing.ts");
    const listed = Object.keys(map.files).length;
    assert.equal(listed + map.other_folders!.length, 41);
    assert.match(map.other_folders![0], /^area\d+ \(25\)$/);
    const partial = Object.values(map.files).find(names => names.at(-1)!.startsWith("+"));
    assert.match(partial!.at(-1)!, /^\+\d+ more$/);

    for (let d = 0; d < 200; d++) files[`very-long-folder-name-${d}/a.ts`] = "";
    const wide = (await projectMap(project(t, files), "billing", 3000)).other_folders!;
    assert.ok(JSON.stringify(wide).length <= 600);
    assert.match(wide.at(-1)!, /^\+\d+ more$/);
  });

  it("lists one huge folder in part, skips large and binary files, and removes secrets", async t => {
    const files: Record<string, string> = {
      "big.ts": "export const big = 1;\n" + "x".repeat(300_000), "binary.ts": "export const binary = 1;\0",
      "keys.ts": 'export const key = "sk-ant-api03-' + "a".repeat(40) + '";\n',
    };
    for (let i = 0; i < 500; i++) files[`flat/file${i}.txt`] = "";
    const map = await projectMap(project(t, files), "big binary key", 3000, 3000);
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

  it("leaves out weak matches, and keeps matching declarations of a large file", async t => {
    const filler = Array.from({ length: 300 }, (_, i) => `export function unrelated${i}() {}`).join("\n");
    const map = await projectMap(project(t, { "src/billing.ts": `${filler}\nexport function billingInvoiceTotal() {}\n`,
      "src/other.ts": "export const total = 1;", "src/invoice/billing-total.ts": "export const x1y = 1;" }), "billing invoice total", 3000, 2000);
    assert.deepEqual(Object.keys(map.code!).sort(), ["src/billing.ts", "src/invoice/billing-total.ts"]);
    assert.equal(map.code!["src/billing.ts"].at(-1), "301: export function billingInvoiceTotal() {}");
  });

  it("shows what classes and exported objects offer, not how", async t => {
    const map = await projectMap(project(t, { "store/db.js": "export const db = {\n  get(table, id) { return rows; },\n  put(table, row) {\n    if (row) { save(row); }\n  },\n};\nconst ab = 1;\n",
      "store/pool.ts": "export class Pool extends Base {\n  #size = 1;\n  private rows = 2;\n  constructor(max: number) {\n    super();\n  }\n  // note\n  static async open<T>(id: string): Promise<T> {\n    for (const a of b) use(a);\n  }\n}\n" }), "store pool", 3000, 3000);
    assert.deepEqual(map.code!["store/db.js"], ["1: export const db = {\n  get(table, id) { return rows; },\n  put(table, row) {"]);
    assert.deepEqual(map.code!["store/pool.ts"], ["1: export class Pool extends Base {\n  constructor(max: number) {\n  static async open<T>(id: string): Promise<T> {"]);
  });

  it("shows a file whose path the request spells out", async t => {
    const files = { "src/db.js": "export const db = {\n  get(id) {},\n};\n", "src/orders/list.js": "export function listOrders() {}\n", "lib/xyz.js": "export const xyz = 1;\n" };
    const map = await projectMap(project(t, files), "Change the orders in src/orders, and ./src/db.js.", 3000, 3000);
    assert.deepEqual(Object.keys(map.code!).sort(), ["src/db.js", "src/orders/list.js"]);
  });

  it("prefers a named file when room is short, and reads a long request quickly", async t => {
    const files = Object.fromEntries([...Array.from({ length: 30 }, (_, i) => [`orders/orders${i}.js`, `export function orders${i}() {}\n`]), ["src/db.js", "export const db = {\n};\n"]]);
    const start = Date.now();
    const map = await projectMap(project(t, files), "orders in src/db.js " + "a".repeat(300_000), 3000, 100);
    assert.deepEqual(Object.keys(map.code!), ["src/db.js"]);
    assert.ok(Date.now() - start < 3000);
  });

  it("lists folders with special names and short names after a long one", async t => {
    const map = await projectMap(project(t, { "__proto__/a.ts": "", ["src/" + "a".repeat(200) + ".ts"]: "", "src/b.ts": "" }), "x", 180);
    assert.deepEqual(Object.keys(map.files).sort(), ["__proto__", "src"]);
    const long = await projectMap(project(t, { ["a".repeat(120) + ".ts"]: "", ["b".repeat(120) + ".ts"]: "", ["c".repeat(120) + ".ts"]: "", ["d".repeat(120) + ".ts"]: "", "z.ts": "" }), "x", 400);
    assert.ok(long.files["."].includes("z.ts"));
  });

  it("leaves out what task copies leave out, and the contents of hard links", async t => {
    const ws = project(t, { ".building-blocks-checkpoints/run.json": "{}", ".env.example": "", "own.ts": "export const own = 1;", "linked.ts": "export const linked = 1;" });
    fs.linkSync(path.join(ws.root, "linked.ts"), ws.root + "-other.ts");
    t.after(() => fs.rmSync(ws.root + "-other.ts", { force: true }));
    const map = await projectMap(ws, "own linked", 3000, 3000);
    assert.deepEqual(map.files, { ".": ["linked.ts", "own.ts"] });
    assert.deepEqual(Object.keys(map.code!), ["own.ts"]);
  });

  it("never reads through a link, and keeps line numbers after a removed key", async t => {
    const pem = ["-----BEGIN PRIVATE KEY-----", "a".repeat(64), "b".repeat(64), "-----END PRIVATE KEY-----"].join("\n");
    const ws = project(t, { "keys.ts": "const pem = `" + pem + "`;\nexport function afterKey() {}\n", "real/code.ts": "export const code = 1;", "binary.ts": "x\0" });
    const map = await projectMap(ws, "keys after", 3000, 3000);
    assert.deepEqual(map.code!["keys.ts"], ["1: const pem = `[REDACTED]", "5: export function afterKey() {}"]);
    fs.symlinkSync(path.join(ws.root, "real"), path.join(ws.root, "swapped"), "junction");
    assert.throws(() => ws.readForMap("swapped/code.ts", 1000), /Links are left out/);
    assert.deepEqual(ws.readForMap("binary.ts", 1000), { text: "", bytes: 2 });
  });

  it("orders files by path alone for planners who may not see code", async t => {
    const ws = project(t, { "aa/plain.ts": "export const x1y = 1;", "zz/plain.ts": "export function billing() {}" });
    assert.deepEqual(Object.keys((await projectMap(ws, "billing", 3000, 3000)).files), ["zz", "aa"]);
    assert.deepEqual(Object.keys((await projectMap(ws, "billing", 3000)).files), ["aa", "zz"]);

    // A lead who may read code shares its scan with one who may not.
    const shared = project(t, { "a/run.ts": 'import "../c/run.js";\n', "b/run.ts": "", "c/run.ts": "", "package.json": '{"type":"module"}' });
    const focus = { mine: ["a"], others: [] }, order = async (code: number) => await projectMap(shared, "other", 3000, code, focus);
    const before = await order(0);
    assert.deepEqual(Object.keys((await order(3000)).files).slice(0, 2), ["a", "c"]);
    assert.deepEqual(await order(0), before);
  });

  it("sums up package.json for leads who may see code", async t => {
    const ws = project(t, { "package.json": JSON.stringify({ type: "module", scripts: { test: "node --test", start: "node ." }, dependencies: { express: "5" }, devDependencies: { tsx: "4" } }) });
    assert.equal((await projectMap(ws, "x", 3000, 3000)).package, "type module; test: node --test; packages: express, tsx");
    assert.equal((await projectMap(ws, "x", 3000)).package, undefined);
    assert.equal((await projectMap(project(t, { "package.json": "{" }), "x", 3000, 3000)).package, undefined);
  });

  it("reads no contents while the workspace is in use, and limits a shared scan", async t => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 1_100; i++) files[`${i % 3}/f${i}.ts`] = `export const word${"abc"[i % 3]} = 1;`;
    const ws = project(t, files);
    let done!: () => void;
    const running = ws.exclusive(() => new Promise<void>(resolve => { done = resolve; }));
    assert.equal(ws.busy, true);
    const during = await projectMap(ws, "worda", 3000, 3000);
    assert.equal(during.code, undefined);
    assert.ok(Object.keys(during.files).length);
    done();
    await running;
    assert.equal(ws.busy, false);
    let reads = 0;
    const read = ws.readForMap.bind(ws);
    ws.readForMap = (file, max) => { reads++; return read(file, max); };
    await Promise.all(["worda", "wordb", "wordc", "0", "1"].map(topic => projectMap(ws, topic, 3000, 3000)));
    assert.ok(reads > 0 && reads <= 1_000, String(reads));
  });

  it("looks at a limited number of names", t => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 50; i++) files[`d${i}/x.ts`] = "";
    assert.deepEqual(project(t, files).files(5, new Set(), 20), { files: [], truncated: true });
  });
});
