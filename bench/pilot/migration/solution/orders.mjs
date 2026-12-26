import { NotFoundError } from "./client.mjs";
const toOrder = (r) => ({ ...r, ...("unit_price" in r ? { unit_price: r.unit_price / 100 } : {}), ...("total" in r ? { total: r.total / 100 } : {}), ...(r.placed_at ? { placed_at: new Date(r.placed_at) } : {}) });
export async function ordersOf(client, user_id) {
  const all = [];
  let cursor;
  do {
    const page = await client.list("orders", { filter: { user_id }, cursor });
    all.push(...page.items);
    cursor = page.next;
  } while (cursor);
  return all.map(toOrder).sort((a, b) => (a.id < b.id ? -1 : 1));
}
export async function placeOrder(client, { id, user_id, unit_price, quantity }, now) {
  const existing = await client.get("orders", id).catch((e) => { if (e instanceof NotFoundError) return null; throw e; });
  if (existing) throw new Error("Duplicate order " + id);
  return toOrder(await client.put("orders", { id, user_id, quantity, unit_price: Math.round(unit_price * 100), total: Math.round(unit_price * quantity * 100), placed_at: now.toISOString() }));
}
