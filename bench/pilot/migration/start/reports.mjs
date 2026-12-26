import * as db from "./legacy.mjs";

/** Dollars and number of orders per user name, highest total first, then by name. Orders of removed users count under "(removed)". */
export function salesByUser(client, cb) {
  db.list(client, "orders", {}, (err, orders) => {
    if (err) return cb(err);
    db.list(client, "users", {}, (err, users) => {
      if (err) return cb(err);
      const names = new Map(users.map((u) => [u.id, u.name]));
      const rows = new Map();
      for (const order of orders) {
        const name = names.get(order.user_id) ?? "(removed)";
        const row = rows.get(name) ?? { name, orders: 0, total: 0 };
        row.orders++;
        row.total = Math.round((row.total + order.total) * 100) / 100;
        rows.set(name, row);
      }
      cb(null, [...rows.values()].sort((a, b) => b.total - a.total || (a.name < b.name ? -1 : 1)));
    });
  });
}

/** The latest order as { id, placed_at }, or null without orders. On a tie the lowest id wins. */
export function latestOrder(client, cb) {
  db.list(client, "orders", {}, (err, orders) => {
    if (err) return cb(err);
    let latest = null;
    for (const order of orders) if (!latest || order.placed_at > latest.placed_at) latest = order;
    cb(null, latest && { id: latest.id, placed_at: latest.placed_at });
  });
}
