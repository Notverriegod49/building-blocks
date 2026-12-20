import { SwarmAdapterError, type CallContext } from "../types.js";

function malformed(): never {
  throw new SwarmAdapterError({
    code: "output_malformed", retryable: false,
    message: "Malformed or interrupted OpenAI event stream",
  });
}

/** Consume a single-choice Chat Completions stream in the same request and
 * accounting scope as complete(). No partial text or tool calls escape. */
export async function readOpenAiEvents(response: Response, maxBytes: number, ctx: CallContext) {
  const reader = response.body?.getReader();
  if (!reader) malformed();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0, chunks = 0, done = false, text = "", model: string | undefined;
  let finish: string | undefined, usage: unknown;
  const calls = new Map<number, { id: string; function: { name: string; arguments: string } }>();
  let data: string[] = [];

  function line(value: string) {
    if (value !== "") {
      if (value.startsWith("data:")) data.push(value.slice(5).trimStart());
      return;
    }
    if (data.length === 0) return;
    const payload = data.join("\n");
    data = [];
    if (payload.trim() === "[DONE]") { done = true; return; }
    let event;
    try { event = JSON.parse(payload); } catch { malformed(); }
    if (event?.error) {
      if (event.error.code === "content_filter") {
        throw new SwarmAdapterError({ code: "content_filtered", retryable: false, message: "Provider blocked output" });
      }
      malformed();
    }
    if (!Array.isArray(event?.choices)) malformed();
    if (typeof event.model === "string") model = event.model;
    if (event.usage) usage = event.usage;
    // Log only powers of two. Even a pathological 10 MiB response has
    // fewer than 24 such events. Never publish text, arguments or model ids.
    ++chunks;
    if ((chunks & (chunks - 1)) === 0) ctx.onStreamProgress?.(chunks, bytes);
    if (!event.choices.length) return;
    if (event.choices.length !== 1 || finish) malformed();
    const choice = event.choices[0];
    if (choice?.index !== undefined && choice.index !== 0) malformed();
    const delta = choice?.delta ?? {};
    if (delta.refusal || choice?.finish_reason === "content_filter") {
      throw new SwarmAdapterError({ code: "content_filtered", retryable: false, message: "Provider blocked output" });
    }
    if (delta.content != null && typeof delta.content !== "string") malformed();
    text += delta.content ?? "";
    if (delta.tool_calls !== undefined && !Array.isArray(delta.tool_calls)) malformed();
    for (const part of delta.tool_calls ?? []) {
      const i = part?.index;
      if (!Number.isSafeInteger(i) || i < 0 || i > 1023) malformed();
      const call = calls.get(i) ?? { id: "", function: { name: "", arguments: "" } };
      for (const field of [part.id, part.function?.name, part.function?.arguments]) {
        if (field != null && typeof field !== "string") malformed();
      }
      call.id += part.id ?? "";
      call.function.name += part.function?.name ?? "";
      call.function.arguments += part.function?.arguments ?? "";
      calls.set(i, call);
    }
    if (choice?.finish_reason != null) {
      if (!["stop", "tool_calls", "length"].includes(choice.finish_reason)) malformed();
      finish = choice.finish_reason;
    }
  }

  let pending = "", previousCR = false;
  try {
    while (!done) {
      const chunk = await reader.read();
      if (ctx.abort.aborted) throw new SwarmAdapterError({code:"timeout", retryable:false, message:"Request aborted"});
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maxBytes) malformed();
      let decoded;
      try { decoded = decoder.decode(chunk.value, { stream: true }); } catch { malformed(); }
      // Handle LF, CR and CRLF, including a CRLF split between reads.
      for (const character of decoded) {
        if (character === "\n" && previousCR) { previousCR = false; continue; }
        previousCR = character === "\r";
        if (!previousCR && character !== "\n") { pending += character; continue; }
        line(pending);
        pending = "";
        if (done) break;
      }
    }
    if (!done || !finish || (finish === "tool_calls" && !calls.size)) malformed();
    const tool_calls = Array.from({ length: calls.size }, (_, index) => {
      const call = calls.get(index);
      if (!call?.id || !call.function.name || finish !== "tool_calls") malformed();
      try {
        const input = JSON.parse(call.function.arguments);
        if (!input || typeof input !== "object" || Array.isArray(input)) malformed();
      } catch { malformed(); }
      return call;
    });
    return { model, usage, choices: [{ message: { content: text, tool_calls }, finish_reason: finish }] };
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
