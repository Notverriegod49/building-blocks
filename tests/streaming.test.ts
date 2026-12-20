import { it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { AdapterRegistry, OpenAiCompatibleAdapter } from "../src/adapters/index.js";
import { mapHttpError } from "../src/adapters/base.js";
import { CallPipeline, BudgetTracker } from "../src/routing/pipeline.js";
import { DEFAULT_LIMITS, ModelRouter, normalizeSwarmConfig } from "../src/routing/router.js";
import type { CallContext, NormalizedRequest } from "../src/types.js";

const adapter = new OpenAiCompatibleAdapter();
const entry = {provider:adapter.id, model:"test", capabilities:{streaming:true}, base_url:"http://127.0.0.1:9/v1"};
const req: NormalizedRequest = { system:"", messages:[{role:"user",content:[{type:"text",text:"Hi"}]}] };
const ctx: CallContext = { tier:"specialist", task_id:"t", agent_id:"a", swarm_id:"s", trace_id:"trace",
  abort:new AbortController().signal, timeout_ms:3000 };
const data = (v:unknown) => "data: " + JSON.stringify(v) + "\r\n\r\n";
const delta = (value:unknown, finish_reason?:string) => data({choices:[{delta:value,finish_reason}]});
const end = "data: [DONE]\r\n\r\n";
const body = (s:string) => new Response(new ReadableStream({
  start(controller) {
    // Split CRLF, JSON syntax and every multibyte codepoint.
    for (const byte of Buffer.from(s)) controller.enqueue(Uint8Array.of(byte));
    controller.close();
  },
}), {headers:{"content-type":"text/event-stream"}});

it("reassembles interleaved fragmented tool calls, usage and UTF-8 in complete()", async t => {
  t.mock.method(globalThis,"fetch",async (_url:unknown,opts:RequestInit) => {
    const request = JSON.parse(String(opts.body));
    assert.equal(request.stream,true);
    assert.deepEqual(request.stream_options,{include_usage:true});
    return body(": keepalive\n\n" + delta({content:"☕"}) +
      delta({tool_calls:[{index:0,id:"id0",function:{name:"s",arguments:'{"n":'}},
        {index:1,id:"id1",function:{name:"g",arguments:"{"}}]}) +
      delta({tool_calls:[{index:1,function:{name:"et",arguments:"}"}},
        {index:0,function:{name:"et",arguments:"2}"}}]},"tool_calls") +
      data({choices:[],usage:{prompt_tokens:18,completion_tokens:7}}) + end);
  });
  const result = await adapter.complete(req,entry,ctx);
  assert.equal(result.text,"☕");
  assert.equal(result.stop_reason,"tool_use");
  assert.deepEqual(result.tool_calls,[{id:"id0",name:"set",input:{n:2}},{id:"id1",name:"get",input:{}}]);
  assert.deepEqual(result.usage,{input_tokens:18,output_tokens:7});
});

it("uses real HTTP SSE, publishes bounded count-only progress before EOF and reconciles one bill", async t => {
  let finish!: () => void;
  const barrier = new Promise<void>(resolve => { finish = resolve; });
  const server = createServer(async (_req,res) => {
    res.writeHead(200,{"content-type":"text/event-stream"});
    res.write(delta({content:"sensitive"}));
    await barrier;
    res.end(delta({content:"x"}).repeat(1024) + delta({},"stop") +
      data({choices:[],usage:{prompt_tokens:77,completion_tokens:23}}) + end);
  });
  server.listen(0,"127.0.0.1");
  t.after(() => {finish(); server.closeAllConnections(); server.close();});
  await once(server,"listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const registry = new AdapterRegistry();
  registry.register(adapter);
  const pipeline = new CallPipeline(registry,new ModelRouter(registry));
  const config = normalizeSwarmConfig({models:{m:{...entry,base_url:"http://127.0.0.1:" + address.port + "/v1"}},
    model_bindings:{tiers:{specialist:"m"}},skip_validation_pings:true});
  const budget = new BudgetTracker();
  const updates: Record<string,unknown>[] = [];
  await pipeline.execute({swarm_id:"s",config,limits:DEFAULT_LIMITS,budget,
    agent:{agent_id:"a",tier:"specialist"},request:req,callbacks:{onEvent(type,payload){
      if (type === "model_stream_progress") {updates.push(payload); finish();}
    }}});
  assert.equal(updates.length,11);
  assert.doesNotMatch(JSON.stringify(updates), /sensitive/);
  assert.equal(updates.at(-1)!.chunks,1024);
  assert.equal(budget.snapshot(config).total_tokens,100);
  assert.deepEqual(budget.getReserved(),{tokens:0,cost:0});
});

for (const [name,s] of Object.entries({
  "early EOF":delta({content:"private"},"stop"),
  "missing finish":delta({content:"private"}) + end,
  "malformed JSON":"data: private\n\n" + end,
  "truncated tool":delta({tool_calls:[{index:0,id:"id",function:{name:"a",arguments:"{"}}]},"tool_calls") + end,
  "provider event error":data({error:{message:"private"}}) + end,
})) it("fails closed on " + name, async t => {
  t.mock.method(globalThis,"fetch",async () => body(s));
  await assert.rejects(adapter.complete(req,entry,ctx),(e: Error & {code:string}) =>
    e.code === "output_malformed" && !e.message.includes("private"));
});

it("preserves max-token finish and estimates missing usage",async t => {
  t.mock.method(globalThis,"fetch",async () => body(delta({content:"partial"},"length") + end));
  const result = await adapter.complete(req,entry,ctx);
  assert.equal(result.stop_reason,"max_tokens");
  assert.equal(result.usage.estimated,true);
});
it("keeps real HTTP cancellation active during stream and never retries caller abort",async t => {
  const controller = new AbortController();
  const server = createServer((_req,res) => {
    res.writeHead(200,{"content-type":"text/event-stream"});
    res.write(delta({content:"private"}));
  });
  server.listen(0,"127.0.0.1");
  t.after(() => {server.closeAllConnections();server.close();});
  await once(server,"listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const target = {...entry,base_url:"http://127.0.0.1:" + address.port};
  await assert.rejects(adapter.complete(req,target,{...ctx,abort:controller.signal,
    onStreamProgress:()=>controller.abort(new Error("private"))}),{code:"timeout",retryable:false});
  await assert.rejects(adapter.complete(req,target,{...ctx,timeout_ms:100}),{code:"timeout",retryable:true});
});

it("distinguishes transport refusal, model refusal and caller abort",() => {
  for (const error of [new Error("connect ECONNREFUSED"),new Error("Connection refused"),
      Object.assign(new Error("connect failed"),{code:"ECONNREFUSED"})]) {
    assert.equal(mapHttpError(error).code,"server_error");
    assert.equal(mapHttpError(error).retryable,true);
  }
  assert.equal(mapHttpError(new Error("Provider refused output")).code,"content_filtered");
  assert.equal(mapHttpError(new DOMException("Aborted","AbortError")).retryable,false);
});
