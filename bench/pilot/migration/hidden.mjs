import { readFileSync } from "node:fs";
import { check, eq, throws } from "./_check.mjs";
import { connect } from "./client.mjs";
const at = (day, time = "00:00:00.000") => `2026-01-${String(day).padStart(2, "0")}T${time}Z`;
const D = (...args) => new Date(at(...args));
const client = (hooks) => connect({
  users: [{ id: "u1", name: "Ann", created_at: at(1) }, { id: "u2", name: "Bob", created_at: at(1), updated_at: at(2) }, { id: "u3", name: "Cy", created_at: at(1) }, { id: "u4", name: "Di", created_at: at(1) }],
  orders: [1, 2, 3, 4, 5, 6, 7, 8].map((n) => ({ id: "o" + n, user_id: n === 8 ? "gone" : n % 2 ? "u1" : "u4", quantity: 1, unit_price: 10, total: 10 * n, placed_at: at(n > 5 ? 6 : n) })),
  invoices: [1, 2, 3, 4, 5].map((n) => ({ id: "INV-" + n, status: n === 5 ? "paid" : "open", total: 1005 * n, due_at: at(n) })),
  products: [["Desk lamp", 1999], ["Lampshade", 500], ["Chair", null], ["LAMP oil", 500], ["Table", 9999]].map(([name, price], i) => ({ id: "p" + (i + 1), name, price })),
  events: [5, 3, 1, 3, 9].map((day, i) => ({ id: "e" + (i + 1), user_id: i % 2 ? "u2" : "u1", created_at: at(day) })),
}, hooks);
const down = (op) => client({ before: (o) => { if (o === op) throw new Error("network down"); } });
const on = (module, name, fn) => check(module, name, async () => fn(await import(`./${module}.mjs`)));
for (const m of ["users", "orders", "invoices", "reports", "search", "audit"]) on(m, "no longer uses legacy.mjs", () => eq(/["'`]\.\/legacy\.mjs["'`]/.test(readFileSync(new URL(`./${m}.mjs`, import.meta.url), "utf8")), false));

on("users", "dates are Date objects", async (m) => eq(await m.findUser(client(), "u2"), { id: "u2", name: "Bob", created_at: D(1), updated_at: D(2) }));
on("users", "missing user is null", async (m) => eq(await m.findUser(client(), "x"), null));
on("users", "other errors pass through", (m) => throws(() => m.findUser(down("get"), "u1"), "Error"));
on("users", "rename stores and returns", async (m) => {
  const c = client();
  eq(await m.renameUser(c, "u1", "Eve", D(9)), { id: "u1", name: "Eve", created_at: D(1), updated_at: D(9) });
  eq(await c.get("users", "u1"), { id: "u1", name: "Eve", created_at: at(1), updated_at: at(9) });
});
on("users", "rename of an unknown user", async (m) => { let message; try { await m.renameUser(client(), "x", "E", D(1)); } catch (e) { message = e.message; } eq(message, "Unknown user x"); });
on("users", "remove", async (m) => { const c = client(); eq([await m.removeUser(c, "u1"), await m.removeUser(c, "u1")], [true, false]); });
on("users", "remove passes other errors", (m) => throws(() => m.removeUser(down("remove"), "u1"), "Error"));

on("orders", "every page, by id", async (m) => eq((await m.ordersOf(client(), "u1")).map((o) => [o.id, o.total]), [["o1", 0.1], ["o3", 0.3], ["o5", 0.5], ["o7", 0.7]]));
on("orders", "dollars and dates", async (m) => eq((await m.ordersOf(client(), "gone"))[0], { id: "o8", user_id: "gone", quantity: 1, unit_price: 0.1, total: 0.8, placed_at: D(6) }));
on("orders", "stores whole cents", async (m) => {
  const c = client();
  eq((await m.placeOrder(c, { id: "n", user_id: "u1", unit_price: 1.1, quantity: 3 }, D(8))).total, 3.3);
  eq(await c.get("orders", "n"), { id: "n", user_id: "u1", quantity: 3, unit_price: 110, total: 330, placed_at: at(8) });
});
on("orders", "duplicate", async (m) => { let message; try { await m.placeOrder(client(), { id: "o1", user_id: "u1", unit_price: 1, quantity: 1 }, D(1)); } catch (e) { message = e.message; } eq(message, "Duplicate order o1"); });
on("orders", "a failed lookup stores nothing", async (m) => {
  let puts = 0;
  const c = client({ before: (op) => { if (op === "put") puts++; if (op === "get") throw new Error("network down"); } });
  await throws(() => m.placeOrder(c, { id: "n", user_id: "u1", unit_price: 1, quantity: 1 }, D(1)), "Error");
  eq(puts, 0);
});

on("invoices", "line", async (m) => eq([await m.invoiceLine(client(), "INV-2"), await m.invoiceLine(client(), "x")], ["INV-2: $20.10, due 2026-01-02", null]));
on("invoices", "overdue across pages, by id", async (m) => eq(await m.overdue(client(), D(4)), ["INV-1", "INV-2", "INV-3"]));
on("invoices", "pay", async (m) => {
  const c = client();
  eq([await m.payInvoice(c, "INV-1", D(9)), await m.payInvoice(c, "INV-1", D(10))], [10.05, 0]);
  eq(await c.get("invoices", "INV-1"), { id: "INV-1", status: "paid", total: 1005, due_at: at(1), paid_at: at(9) });
});
on("invoices", "pay an unknown invoice", async (m) => { let message; try { await m.payInvoice(client(), "x", D(1)); } catch (e) { message = e.message; } eq(message, "Unknown invoice x"); });
on("invoices", "a failed save is an error", (m) => throws(() => m.payInvoice(down("put"), "INV-1", D(1)), "Error"));

on("reports", "sales over all pages", async (m) => eq(await m.salesByUser(client()), [{ name: "Ann", orders: 4, total: 1.6 }, { name: "Di", orders: 3, total: 1.2 }, { name: "(removed)", orders: 1, total: 0.8 }]));
on("reports", "ties by name", async (m) => eq((await m.salesByUser(connect({ users: [{ id: "a", name: "Zed" }, { id: "b", name: "Amy" }], orders: [{ id: "1", user_id: "a", total: 5 }, { id: "2", user_id: "b", total: 5 }] }))).map((r) => r.name), ["Amy", "Zed"]));
on("reports", "latest order, lowest id on a tie", async (m) => eq(await m.latestOrder(client()), { id: "o6", placed_at: D(6) }));
on("reports", "no orders", async (m) => eq([await m.latestOrder(connect({})), await m.salesByUser(connect({}))], [null, []]));

on("search", "any case, by id, limited", async (m) => eq((await m.searchProducts(client(), "lAmP", 2)).map((p) => p.id), ["p1", "p2"]));
on("search", "finds matches on later pages", async (m) => eq((await m.searchProducts(client(), "lamp", 9)).map((p) => [p.id, p.price]), [["p1", 19.99], ["p2", 5], ["p4", 5]]));
on("search", "null price stays null", async (m) => eq(await m.searchProducts(client(), "chair", 1), [{ id: "p3", name: "Chair", price: null }]));
on("search", "price limit in dollars", async (m) => eq((await m.productsUpTo(client(), 19.99)).map((p) => p.id), ["p2", "p4", "p1"]));

on("audit", "purges oldest first, one at a time", async (m) => {
  const order = [];
  const c = client({ before: (op, _, id) => { if (op === "remove") order.push(id); } });
  eq([await m.purge(c, D(5)), order], [3, ["e3", "e2", "e4"]]);
});
on("audit", "skips events someone else removed", async (m) => {
  const c = client();
  const remove = c.remove;
  c.remove = async (table, id) => { if (id === "e2") await remove(table, id); return remove(table, id); };
  eq(await m.purge(c, D(5)), 2);
});
on("audit", "stops at the first error", async (m) => {
  let removes = 0;
  await throws(() => m.purge(client({ before: (op) => { if (op === "remove" && ++removes === 2) throw new Error("network down"); } }), D(5)), "Error");
  eq(removes, 2);
});
on("audit", "last seen", async (m) => eq([await m.lastSeen(client(), "u1"), await m.lastSeen(client(), "x")], [D(9), null]));
