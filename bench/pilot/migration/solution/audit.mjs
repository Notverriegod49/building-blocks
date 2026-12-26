import { NotFoundError } from "./client.mjs";
async function events(client, filter) {
  const out = [];
  let cursor;
  do {
    const page = await client.list("events", { filter, cursor });
    out.push(...page.items);
    cursor = page.next;
  } while (cursor);
  return out.map((e) => ({ ...e, created_at: new Date(e.created_at) })).sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1));
}
export async function purge(client, cutoff) {
  let removed = 0;
  for (const event of (await events(client, {})).filter((e) => e.created_at < cutoff)) {
    try { await client.remove("events", event.id); removed++; } catch (e) { if (!(e instanceof NotFoundError)) throw e; }
  }
  return removed;
}
export async function lastSeen(client, user_id) {
  return (await events(client, { user_id })).at(-1)?.created_at ?? null;
}
