async function all(client, table) {
  const out = [];
  let cursor;
  do {
    const page = await client.list(table, { cursor });
    out.push(...page.items);
    cursor = page.next;
  } while (cursor);
  return out.sort((a, b) => (a.id < b.id ? -1 : 1));
}
export async function salesByUser(client) {
  const [orders, users] = await Promise.all([all(client, "orders"), all(client, "users")]);
  const names = new Map(users.map((u) => [u.id, u.name]));
  const rows = new Map();
  for (const order of orders) {
    const name = names.get(order.user_id) ?? "(removed)";
    const row = rows.get(name) ?? { name, orders: 0, total: 0 };
    row.orders++;
    row.total += order.total;
    rows.set(name, row);
  }
  return [...rows.values()].map((r) => ({ ...r, total: r.total / 100 })).sort((a, b) => b.total - a.total || (a.name < b.name ? -1 : 1));
}
export async function latestOrder(client) {
  let latest = null;
  for (const order of await all(client, "orders")) if (!latest || new Date(order.placed_at) > new Date(latest.placed_at)) latest = order;
  return latest && { id: latest.id, placed_at: new Date(latest.placed_at) };
}
