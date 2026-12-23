import { describe, it, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { containerArgs, containerSettings } from "../src/tools/container.js";
import { runCommand } from "../src/tools/command.js";
import { ExecutionRuntime, Workspace } from "../src/tools/workspace.js";

const image = "node:22-alpine";
function folder(t: TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(tmpdir(), "container-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  fs.mkdirSync(path.join(root, "app"));
  return root;
}
/** Values that follow a repeated option. */
const values = (args: string[], option: string) => args.flatMap((a, i) => a === option ? [args[i + 1]] : []);

describe("container settings", () => {
  it("fills in strict defaults", () => {
    assert.deepEqual(containerSettings({ image }), { image, engine: "docker", network: false, memory: "2g", cpus: 2, pids: 512, user: undefined });
  });

  it("refuses settings that are misspelled, out of range or could become engine options", () => {
    for (const [bad, why] of [
      [null, /must be an object/], [[], /must be an object/], [{}, /image/], [{ image: "--privileged" }, /image/], [{ image: "a b" }, /image/],
      [{ image, netwrok: true }, /unknown setting "netwrok"/], [{ image, engine: "sh" }, /engine/], [{ image, network: "yes" }, /network/],
      [{ image, memory: "2" }, /memory/], [{ image, memory: "0g" }, /memory/], [{ image, cpus: 0 }, /cpus/], [{ image, cpus: NaN }, /cpus/],
      [{ image, pids: -1 }, /pids/], [{ image, user: "root" }, /user/],
    ] as const) assert.throws(() => containerSettings(bad), why, JSON.stringify(bad));
    assert.throws(() => new ExecutionRuntime({ root: tmpdir(), container: { image: "" } }), /execution\.container\.image/);
  });
});

describe("container arguments", () => {
  const build = (extra: object = {}, readonly = [{ source: "/w/.git", target: ".git" }]) =>
    containerArgs(containerSettings({ image, ...extra }), "bb-1", "/w", ["npm", "test", "--privileged"], readonly, { uid: 1000, gid: 1001 });

  it("removes privileges, network and access to anything but the workspace", () => {
    const args = build();
    for (const [option, value] of Object.entries({ "--network": "none", "--cap-drop": "ALL", "--security-opt": "no-new-privileges", "--pull": "never",
      "--memory": "2g", "--memory-swap": "2g", "--cpus": "2", "--pids-limit": "512", "--user": "1000:1001", "--name": "bb-1" })) {
      assert.deepEqual(values(args, option), [value], option);
    }
    assert.ok(args.includes("--read-only") && args.includes("--rm"));
    assert.deepEqual(values(args, "--mount"), ["type=bind,source=/w,target=/workspace", "type=bind,source=/w/.git,target=/workspace/.git,readonly"]);
    // Everything after the image belongs to the command.
    assert.deepEqual(args.slice(args.indexOf("--entrypoint")), ["--entrypoint", "npm", image, "test", "--privileged"]);
    assert.ok(values(args, "--env").includes("HTTPS_PROXY="));
  });

  it("applies the operator's choices", () => {
    const args = build({ engine: "podman", network: true, user: "0:0", memory: "512m" });
    assert.deepEqual(values(args, "--network"), ["bridge"]);
    assert.deepEqual(values(args, "--user"), ["0:0"]);
    assert.deepEqual(values(args, "--memory-swap"), ["512m"]);
    assert.ok(args.includes("--http-proxy=false"));
    assert.ok(!values(args, "--env").includes("HTTPS_PROXY="));
    assert.throws(() => containerArgs(containerSettings({ image }), "x", "/a,readonly", ["x"], []), /comma/);
  });
});

describe("commands with a container configured", () => {
  it("never fall back to this machine", async t => {
    const root = folder(t);
    const PATH = process.env.PATH, Path = process.env.Path;
    t.after(() => { process.env.PATH = PATH; if (Path !== undefined) process.env.Path = Path; });
    const ws = new ExecutionRuntime({ root, container: { image }, commands: {
      mark: { argv: [process.execPath, "-e", "require('fs').writeFileSync('ran', '')"] } } }).workspace("app");
    process.env.PATH = path.join(root, "app");
    if (Path !== undefined) process.env.Path = process.env.PATH;
    const result = await ws.run("mark");
    assert.equal(result.ok, false);
    assert.match(result.error!, /"docker" was not found on PATH/);
    assert.ok(!fs.existsSync(path.join(root, "app", "ran")));
    assert.equal(ws.unsafe, false);
  });

  it("refuse a workspace that holds a dotenv file", async t => {
    const root = folder(t);
    fs.mkdirSync(path.join(root, "app", "api"));
    fs.writeFileSync(path.join(root, "app", "api", ".env"), "KEY=1");
    fs.writeFileSync(path.join(root, "app", ".env.example"), "KEY=");
    const ws = new ExecutionRuntime({ root, container: { image }, commands: { x: { argv: ["x"] } } }).workspace("app");
    await assert.rejects(ws.run("x"), /"api\/\.env" is in the workspace/);
  });
});

// These start real containers. CI pulls the image first and lists the engines to test.
for (const engine of (process.env.BUILDING_BLOCKS_TEST_CONTAINERS ?? "").split(",").filter(Boolean) as Array<"docker" | "podman">) {
  describe(`real ${engine} containers`, () => {
    const full = engine === "podman" ? "docker.io/library/" + image : image;
    const setup = (t: TestContext, script: string, extra: object = {}, timeout_ms = 60_000) => {
      const root = folder(t);
      fs.writeFileSync(path.join(root, "app", "run.cjs"), script);
      const runtime = new ExecutionRuntime({ root, container: { image: full, engine, ...extra }, commands: { go: { argv: ["node", "run.cjs"], timeout_ms } } });
      return { root, app: path.join(root, "app"), runtime, ws: runtime.workspace("app") };
    };
    const left = () => execFileSync(engine, ["ps", "--all", "--quiet", "--filter", "name=bb-"]).toString().trim();

    it("runs in the workspace as the same user, cut off from the machine and the network", async t => {
      const outside = path.join(tmpdir(), "bb-outside-" + process.pid);
      fs.writeFileSync(outside, "host");
      t.after(() => fs.rmSync(outside));
      process.env.BB_FAKE_SECRET = "host-only";
      t.after(() => { delete process.env.BB_FAKE_SECRET; });
      const { app, ws } = setup(t, `
        const fs = require("fs"), dns = require("dns"), net = require("net");
        const can = f => { try { f(); return true; } catch { return false; } };
        fs.writeFileSync("made.txt", "hello");
        fs.writeFileSync("/tmp/ok", "");
        const out = { cwd: process.cwd(), secret: process.env.BB_FAKE_SECRET ?? null, outside: fs.existsSync(${JSON.stringify(outside)}),
          root: can(() => fs.writeFileSync("/etc/bb", "x")), git: can(() => fs.writeFileSync(".git/hooks/pre-commit", "x")),
          readGit: can(() => fs.readFileSync(".git/config")), modules: can(() => fs.writeFileSync("node_modules/dep/index.js", "x")),
          useModule: require("dep"), caps: /CapEff:\\s*0+\\n/.test(fs.readFileSync("/proc/self/status", "utf8")) };
        const s = net.connect({ host: "1.1.1.1", port: 443, timeout: 3000 });
        const done = online => { s.destroy(); console.log(JSON.stringify({ ...out, online })); };
        s.once("connect", () => done(true)); s.once("error", () => done(false)); s.once("timeout", () => done(false));`);
      fs.mkdirSync(path.join(app, ".git", "hooks"), { recursive: true });
      fs.writeFileSync(path.join(app, ".git", "config"), "");
      fs.mkdirSync(path.join(app, "node_modules", "dep"), { recursive: true });
      fs.writeFileSync(path.join(app, "node_modules", "dep", "index.js"), "module.exports = 7;");
      const result = await ws.run("go");
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.deepEqual(JSON.parse(result.output), { cwd: "/workspace", secret: null, outside: false, root: false, git: false, readGit: true,
        modules: false, useModule: 7, caps: true, online: false });
      assert.equal(fs.readFileSync(path.join(app, "made.txt"), "utf8"), "hello");
      assert.equal(fs.statSync(path.join(app, "made.txt")).uid, process.getuid?.() ?? 0);
      assert.equal(left(), "");
    });

    it("gives a task copy its dependencies without letting it change them", async t => {
      const { root, app, runtime } = setup(t, "");
      fs.mkdirSync(path.join(app, "node_modules", "dep"), { recursive: true });
      fs.writeFileSync(path.join(app, "node_modules", "dep", "index.js"), "module.exports = 7;");
      const copy = path.join(root, "copy", "work");
      fs.mkdirSync(copy, { recursive: true });
      fs.symlinkSync(path.join(app, "node_modules"), path.join(copy, "node_modules"), "junction");
      fs.writeFileSync(path.join(copy, "run.cjs"), `
        let wrote = true; try { require("fs").writeFileSync("node_modules/dep/new.js", ""); } catch { wrote = false; }
        console.log(require("dep"), wrote);`);
      const ws = new Workspace(copy, runtime.commands, true, runtime.container, path.join(app, "node_modules"));
      for (let i = 0; i < 2; i++) {
        const result = await ws.run("go");
        assert.equal(result.output.trim(), "7 false", JSON.stringify(result));
      }
      assert.deepEqual(fs.readdirSync(path.join(app, "node_modules", "dep")), ["index.js"]);
    });

    it("stops the container on timeout and cancellation", async t => {
      const script = `require("child_process").spawn(process.execPath, ["-e", "setInterval(() => require('fs').appendFileSync('ticks', 'x'), 50)"], { detached: true, stdio: "ignore" });
        console.log("started"); setInterval(() => {}, 1000);`;
      const { app, ws, runtime } = setup(t, script, {}, 4_000);
      const late = await ws.run("go");
      assert.match(late.error!, /timed out/);
      assert.equal(late.still_running, undefined);
      assert.equal(left(), "");
      const size = () => fs.statSync(path.join(app, "ticks")).size;
      const before = size();
      assert.ok(before > 0);
      await new Promise(resolve => setTimeout(resolve, 400));
      assert.equal(size(), before);

      const stop = new AbortController();
      setTimeout(() => stop.abort(), 1_500);
      const cancelled = await runCommand({ argv: ["node", "run.cjs"] }, app, stop.signal, { settings: runtime.container!, readonly: [] });
      assert.match(cancelled.error!, /cancelled/);
      assert.equal(cancelled.still_running, undefined);
      assert.equal(left(), "");
      assert.equal(ws.unsafe, false);
    });

    it("reports exit codes, memory limits and a missing image", async t => {
      const failing = await setup(t, "console.error('nope'); process.exit(3);").ws.run("go");
      assert.deepEqual([failing.ok, failing.exit_code, failing.output.trim()], [false, 3, "nope"]);
      const greedy = await setup(t, "const a = []; for (;;) a.push(Buffer.alloc(16 << 20, 1));", { memory: "128m" }).ws.run("go");
      assert.deepEqual([greedy.ok, greedy.error], [false, undefined]);
      const { ws } = setup(t, "", { image: "bb-no-such-image:1" });
      const missing = await ws.run("go");
      assert.match(missing.error!, /engine reported a failure/);
      assert.equal(ws.unsafe, false);
    });
  });
}
