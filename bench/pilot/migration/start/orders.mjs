import * as db from "./legacy.mjs";

/** All orders of a user, by id. */
export function ordersOf(client, user_id, cb) {
  db.list(client, "orders", { user_id }, cb);
}

/** Stores a new order. `unit_price` is in dollars, and so is the total of the returned order. */
export function placeOrder(client, { id, user_id, unit_price, quantity }, now, cb) {
  db.get(client, "orders", id, (err, existing) => {
    if (err) return cb(err);
    if (existing) return cb(new Error("Duplicate order " + id));
    db.put(client, "orders", { id, user_id, quantity, unit_price, total: unit_price * quantity, placed_at: now }, cb);
  });
}
