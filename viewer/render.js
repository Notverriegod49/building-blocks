// Pure HTML renderers for observability surfaces. Every checkpoint-derived
// string passes through esc before interpolation; tones and badge classes
// come from fixed vocabularies, never from checkpoint data.

const num = (n) => Number(n || 0).toLocaleString("en-US");
const pct = (part, whole) =>
  whole > 0 ? Math.min(100, Math.round((part / whole) * 1000) / 10) : null;

const badge = (esc, text, tone = "") =>
  `<span class="badge ${tone}">${esc(text)}</span>`;

const TONE_BY_VERDICT = { accept: "done", revise: "review", reject: "bad" };
const TONE_BY_SEVERITY = { info: "idle", warning: "wait", error: "bad", blocker: "bad" };

function censusChips(census, esc) {
  const chips = (counts) =>
    Object.entries(counts)
      .map(([label, count]) => `<span class="chip">${esc(label)} <b>${count}</b></span>`)
      .join("");
  return `<div class="census"><div><small>Tasks</small>${chips(census.tasks) || '<span class="chip">None recorded</span>'}</div>
<div><small>Teams</small>${chips(census.teams) || '<span class="chip">None recorded</span>'}</div>
<div><small>Agents</small>${chips(census.agents) || '<span class="chip">None recorded</span>'}</div></div>`;
}

function meter(esc, label, value, limit, unit) {
  const p = pct(value, limit);
  return `<div class="meter"><div class="meterline"><span>${esc(label)}</span><b>${num(value)}${limit ? " / " + num(limit) : ""} ${esc(unit)}</b></div>
${p === null ? "" : `<div class="track"><i style="width:${p}%"></i></div><small>${p}%</small>`}</div>`;
}

function usageBlock(esc, u) {
  if (!u.snapshot && !u.recorded)
    return `<p class="note">No usage recorded in this checkpoint.</p>`;
  let html = "";
  if (u.snapshot) {
    const s = u.snapshot;
    const source =
      u.snapshotSource === "checkpoint"
        ? "Recorded budget snapshot (persisted with the checkpoint)"
        : "Recorded budget snapshot (captured at merge)";
    html += `<div class="subhead">${esc(source)}</div>
${meter(esc, "Tokens", s.total_tokens, s.token_budget_total, "tokens")}
${s.cost_ceiling > 0 ? meter(esc, "Cost", s.total_cost, s.cost_ceiling, "cost units") : `<div class="meterline"><span>Cost</span><b>${num(s.total_cost)} cost units · no ceiling configured</b></div>`}
${s.warning_80_triggered ? badge(esc, "80% warning triggered", "wait") : ""}
${s.freeze_95_triggered ? badge(esc, "95% freeze triggered · optional work frozen", "bad") : ""}`;
  }
  if (u.recorded) {
    html += `<div class="subhead">Derived from ${num(u.calls)} recorded call log${u.calls === 1 ? "" : "s"}</div>
<div class="kvgrid">
<span>Input tokens</span><b>${num(u.input_tokens)}</b>
<span>Output tokens</span><b>${num(u.output_tokens)}</b>
<span>Total tokens</span><b>${num(u.total_tokens)}</b>
<span>Cost units</span><b>${num(u.cost_units)}</b>
<span>Errors</span><b>${num(u.errors)}</b>
<span>Fallbacks</span><b>${num(u.fallbacks)}</b>
</div>
${u.estimated ? `<p class="note">Some call usage is provider-estimated.</p>` : ""}
${!u.snapshot && u.token_budget_total ? meter(esc, "Tokens vs configured budget", u.total_tokens, u.token_budget_total, "tokens") : ""}`;
  } else {
    html += `<p class="note">No call logs recorded; nothing to derive.</p>`;
  }
  return html;
}

export function runView(obs, h) {
  const { esc, icon, icons } = h;
  const I = (name, size = 16) => (icons[name] ? icon(icons[name], size) : "");
  const simulatedNote = obs.simulated
    ? `<div class="banner">${I("Info")} Simulated demo — assignments, messages and states are illustrative, not runtime evidence.</div>`
    : "";

  const tierRows = obs.tiers
    .map((t) => {
      const detail =
        t.calls > 0
          ? `<b>${num(t.calls)}</b> call${t.calls === 1 ? "" : "s"} · ${num(t.agents)} agent${t.agents === 1 ? "" : "s"} · ${num(t.total_tokens)} tokens · ${num(t.cost_units)} cost units${t.errors ? ` · ${num(t.errors)} error${t.errors === 1 ? "" : "s"}` : ""}${t.fallbacks ? ` · ${num(t.fallbacks)} fallback${t.fallbacks === 1 ? "" : "s"}` : ""}`
          : `<span class="nocalls">No recorded model calls${t.boundAlias ? ` · bound to “${esc(t.boundAlias)}” (configuration only)` : ""}</span>`;
      return `<div class="tierrow"><span class="tierlabel">${esc(t.label)}</span><span class="tierdetail">${detail}</span></div>`;
    })
    .join("");

  const channelChips = Object.entries(obs.messages.byChannel)
    .map(([ch, n]) => `<span class="chip">${esc(ch.replaceAll("_", " "))} <b>${n}</b></span>`)
    .join("");
  const deliveryNote = obs.simulated
    ? "Simulated messages are illustrative; no delivery is recorded."
    : obs.messages.consumptionTracked
      ? "Delivery evidence is recipient consumption (consumed_by / consumed_at). Unconsumed messages have no delivery proof; team broadcasts are not consumed by the specialist mailbox."
      : "This checkpoint records no consumption fields. Messages are stored on the blackboard; delivery cannot be confirmed.";

  const verdictChips = Object.entries(obs.reviews.verdicts)
    .map(([v, n]) => `<span class="chip ${TONE_BY_VERDICT[v] || ""}">${esc(v)} <b>${n}</b></span>`)
    .join("");

  const gateRows = obs.gates.results
    .map(
      (g) => `<div class="gaterow">${badge(esc, g.passed ? "passed" : "failed", g.passed ? "done" : "bad")}<b>${esc(g.gate_id)}</b>${g.notes ? `<span>${esc(g.notes)}</span>` : ""}</div>`,
    )
    .join("");
  const evaluated = new Set(obs.gates.results.map((g) => g.gate_id));
  const pendingGates = obs.gates.planned
    .filter((g) => !evaluated.has(g.gate_id))
    .map(
      (g) => `<div class="gaterow">${badge(esc, "not evaluated", "idle")}<b>${esc(g.gate_id)}</b>${g.requires_human ? badge(esc, "requires human sign-off", "wait") : ""}</div>`,
    )
    .join("");
  const blockedProblems = obs.gates.mergeBlocked
    .flat()
    .map((p) => `<li>${esc(p)}</li>`)
    .join("");
  const refusalRows = (obs.gates.refusals || [])
    .map((r) => {
      const reasons = [
        ...(r.failed_gates || []).map((g) => `gate ${g} failed`),
        ...(r.problems || []),
      ];
      return `<li>Round ${num(r.round)}: ${reasons.map(esc).join(" · ") || "no passing evidence"}</li>`;
    })
    .join("");

  const flagRows = obs.flags
    .map(
      (f) => `<div class="flagrow">${badge(esc, f.severity, TONE_BY_SEVERITY[f.severity] || "idle")}<span>${esc(f.text)}${f.evidence?.length ? ` <small>${esc(f.evidence.join(", "))}</small>` : ""}</span></div>`,
    )
    .join("");

  return `<div class="runwrap">
${simulatedNote}
<article class="runcard wide">
<h3>${I("Activity")} Run state</h3>
<div class="kvgrid">
<span>Phase</span><b>${esc(obs.phase || "not recorded")}</b>
${obs.classification ? `<span>Profile</span><b>${esc(obs.classification.profile_id)} · ${esc(obs.classification.complexity)}</b>
<span>Domain</span><b>${esc(obs.classification.domain)}</b>` : ""}
${obs.schemaVersion ? `<span>Checkpoint schema</span><b>v${esc(obs.schemaVersion)}</b>` : `<span>Checkpoint schema</span><b>legacy (no version field)</b>`}
${obs.recoveredAt ? `<span>Recovered</span><b>${esc(obs.recoveredAt)}</b>` : ""}
</div>
${censusChips(obs.census, esc)}
</article>
<article class="runcard">
<h3>${I("Cpu")} Model calls by tier</h3>
<p class="note">Execution means a recorded provider call. Configuring a lead or orchestrator model does not mean it ran.</p>
${tierRows}
</article>
<article class="runcard">
<h3>${I("Gauge")} Budget &amp; usage</h3>
${usageBlock(esc, obs.usage)}
</article>
<article class="runcard">
<h3>${I("Mail")} Messages &amp; delivery</h3>
<div class="kvgrid">
<span>Recorded</span><b>${num(obs.messages.total)}</b>
${["intent","decision","interface_change","warning","blocker","question","answer","unanswered"].map(kind => {
  const count = obs.messages.updates?.filter(u => u.kind === kind).length;
  return count ? `<span>Peer ${kind}</span><b>${num(count)}</b>` : "";
}).join("")}
<span>Consumed by recipient</span><b>${num(obs.messages.consumed)}</b>
<span>Contract-channel</span><b>${num(obs.messages.contractMessages)}</b>
</div>
<div class="chips">${channelChips || '<span class="chip">None recorded</span>'}</div>
<p class="note">${esc(deliveryNote)}</p>
</article>
<article class="runcard">
<h3>${I("ClipboardCheck")} Reviews &amp; artifacts</h3>
<div class="kvgrid">
<span>Review rounds</span><b>${num(obs.reviews.rounds)}</b>
<span>Escalations</span><b>${num(obs.reviews.escalations)}</b>
<span>Registered artifacts</span><b>${num(obs.artifacts.count)}</b>
</div>
<div class="chips">${verdictChips}</div>
${obs.reviews.withoutArtifact.length ? `<p class="note warn">${esc(`${obs.reviews.withoutArtifact.length} review(s) were recorded against tasks with no deliverable.`)}</p>` : ""}
</article>
<article class="runcard">
<h3>${I("ShieldCheck")} Gates &amp; delivery</h3>
<div class="kvgrid"><span>Final status</span><b>${obs.gates.finalStatus ? badge(esc, obs.gates.finalStatus.replaceAll("_", " "), obs.gates.finalStatus === "delivered" ? "done" : "bad") : "Not merged"}</b></div>
${gateRows || pendingGates ? gateRows + pendingGates : `<p class="note">No gates recorded.</p>`}
${blockedProblems ? `<div class="subhead">Merge blocked</div><ul class="problems">${blockedProblems}</ul>` : ""}
${refusalRows ? `<div class="subhead">Delivery refused before merge</div><ul class="problems">${refusalRows}</ul>` : ""}
</article>
${flagRows ? `<article class="runcard wide"><h3>${I("ShieldAlert")} Integrity flags</h3><p class="note">Derived from recorded fields; these indicate states the current runtime is designed to prevent.</p>${flagRows}</article>` : ""}
<p class="note footer">The viewer shows only saved coordinator state. A provider call may finish between checkpoint writes. No telemetry is invented.</p>
</div>`;
}

// Evidence sub-line for a timeline entry. Returns "" when nothing recorded.
export function evidenceLine(e, esc) {
  const v = e.evidence;
  if (!v) return "";
  const parts = [];
  const add = (text, tone = "") => parts.push(badge(esc, text, tone));
  const plain = (text) => parts.push(`<span>${esc(text)}</span>`);

  if (e.kind === "message" && e.type === "Message") {
    if (v.channel) add(v.channel.replaceAll("_", " "));
    else plain("channel not recorded");
    if (v.from_tier && v.to_tier) plain(`${v.from_tier} → ${v.to_tier}`);
    if (v.contract_id) plain(`contract ${v.contract_id}`);
    if (v.consumed_by) add(`consumed by ${v.consumed_by}`, "done");
    else if (v.delivery === "unconsumed") add("not consumed · no delivery proof", "wait");
    else if (v.delivery === "untracked") add("delivery not recorded", "idle");
  } else if (e.type === "Message consumed") {
    add("delivery recorded", "done");
    if (v.agent_id) plain(`consumed by ${v.agent_id}`);
  } else if (e.kind === "call") {
    if (e.type === "Model stream progress") {
      if (v.trace_id) plain(`trace ${v.trace_id}`);
      if (v.task_id) plain(`task ${v.task_id}`);
    }
    if (v.in_flight) add("in flight · no completion recorded", "wait");
    if (v.tier) add(v.tier.replaceAll("_", " "));
    if (v.alias) plain(v.alias);
    if (v.attempt != null) plain(`attempt ${v.attempt}`);
    if (v.usage)
      plain(
        `${num(v.usage.input_tokens)} in / ${num(v.usage.output_tokens)} out tokens${v.usage.estimated ? " (estimated)" : ""}`,
      );
    if (v.cost_units != null) plain(`${num(v.cost_units)} cost units`);
    if (v.fallback_from) add(`fallback from ${v.fallback_from}`, "wait");
    if (v.error) add(`error: ${v.error.code || "unknown"}`, "bad");
    if (v.error?.message) plain(v.error.message);
    if (v.stop_reason && !v.error) plain(v.stop_reason);
  } else if (e.kind === "tool") {
    if (!v.ok) add("failed", "bad");
    if (v.duration_ms != null) plain(`${num(v.duration_ms)} ms`);
    if (v.exit_code != null) plain(`exit code ${v.exit_code}`);
  } else if (e.kind === "review") {
    if (v.round != null) plain(`round ${v.round}`);
    if (v.reviewer) plain(`reviewer ${v.reviewer}`);
    if (v.verdict) add(v.verdict, TONE_BY_VERDICT[v.verdict] || "");
    if (v.escalated) add("escalated", "bad");
    if (v.rounds != null) plain(`round ${v.rounds}`);
  } else if (e.kind === "gate") {
    if (v.passed === true) add("passed", "done");
    if (v.passed === false) add("failed", "bad");
    if (v.action) add(v.action);
    if (v.notes) plain(v.notes);
    if (v.failed_gates?.length) add(`failed gates: ${v.failed_gates.join(", ")}`, "bad");
    if (v.problems?.length) plain(v.problems.join(" · "));
    if (v.pending_gates?.length) plain(`pending: ${v.pending_gates.join(", ")}`);
  } else if (e.kind === "task") {
    if (v.status) add(String(v.status).replaceAll("_", " "));
    if (v.from && v.to) plain(`${v.from} → ${v.to}`);
    if (v.attempt != null) plain(`attempt ${v.attempt}`);
    if (v.issue_id) plain(`issue ${v.issue_id}`);
    if (v.reason) plain(v.reason);
    if (v.messages_consumed != null) plain(`${v.messages_consumed} message(s) consumed`);
    if (v.upstream_artifacts?.length) plain(`upstream ${v.upstream_artifacts.join(", ")}`);
    if (v.artifact_version != null) plain(`artifact v${v.artifact_version}`);
    if (v.version != null) plain(`v${v.version}`);
    if (v.depends_on?.length) plain(`depends on ${v.depends_on.length} task(s)`);
    if (v.needs?.length) plain(`needs: ${v.needs.join("; ")}`);
    if (v.self_check_passed === false) add("self check failed", "wait");
    if (v.has_deliverable === false) add("no deliverable", "bad");
    if (v.code) add(v.code, "bad");
  } else if (e.kind === "system") {
    if (v.severity) add(v.severity, TONE_BY_SEVERITY[v.severity] || "");
    if (v.source) plain(v.source);
    if (v.author) plain(`by ${v.author}`);
    if (v.category) plain(v.category);
    if (v.action) add(v.action);
    if (v.mode) plain(`${v.mode} run`);
    if (v.calls != null) plain(`${num(v.calls)} recorded call(s)`);
    if (v.specialist_count != null) plain(`${v.specialist_count} specialist(s)`);
    if (v.rationale) plain(v.rationale);
    if (v.details) plain(v.details);
    if (v.status === "open") add("open", "wait");
  }
  return parts.length ? `<div class="ev">${parts.join("")}</div>` : "";
}
