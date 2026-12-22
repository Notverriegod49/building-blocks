import { it } from "node:test";
import assert from "node:assert/strict";
import { redactSecrets } from "../src/security.js";
import { boundedDeliverable } from "../src/swarm/autonomy-runtime.js";
import { httpJsonPost } from "../src/adapters/base.js";
import { readOpenAiEvents } from "../src/adapters/openai-events.js";

const fake = "FAKE".repeat(4);
it("recognizes credential families and preserves ordinary identifiers", () => {
  for (const prefix of ["ghp_", "gho_", "ghs_", "github_pat_", "glpat-", "AKIA", "ASIA",
    "AWS_SECRET_ACCESS_KEY=", "xoxb-", "gsk_", "xai-", "eyJabc.payload.", "ssh://user:"]) {
    assert.ok(!redactSecrets(prefix + fake + "@host").includes(fake), prefix);
  }
  const marker = "-----BEGIN " + "RSA PRIVATE KEY-----";
  assert.ok(!redactSecrets([marker, fake, marker.replace("BEGIN", "END")].join("\n")).includes(fake));
  assert.ok(!redactSecrets(JSON.stringify({ api_key: fake })).includes(fake));
  const normal = "Use a token here. const token = getToken(); 123e4567-e89b-12d3-a456-426614174000 " +
    "abc12345".repeat(5) + " artifact_ref: sha256:" + "f".repeat(64);
  assert.equal(redactSecrets(normal), normal);
  const preview = boundedDeliverable("x".repeat(1988) + " ghp_" + fake) as { preview: string };
  assert.ok(!preview.preview.includes("FAKE"));
});

const ctx = { timeout_ms: 3000, abort: new AbortController().signal };
it("cancels oversized chunked success, error and SSE bodies before EOF", async (t) => {
  for (const [status, stream] of [[200, false], [500, false], [200, true]] as const) {
    let cancelled = false, reads = 0;
    const bytes = new Uint8Array(1024 * 1024).fill(10);
    t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
      pull(controller) { if (++reads > 13) controller.close(); else controller.enqueue(bytes); },
      cancel() { cancelled = true; },
    }), { status }));
    await assert.rejects(httpJsonPost("https://invalid.test", {}, {}, ctx, [],
      stream ? (res, max) => readOpenAiEvents(res, max, ctx as never) : undefined), /max size|event stream/);
    assert.ok(cancelled);
    t.mock.restoreAll();
  }
});

it("redacts before shortening provider errors", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response(" ".repeat(492) + "ghp_" + fake, { status: 400 }));
  await assert.rejects(httpJsonPost("https://invalid.test", {}, {}, ctx), (e: Error) => !e.message.includes("FAKE"));
});
