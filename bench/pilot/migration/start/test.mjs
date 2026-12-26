import assert from "node:assert/strict";
import { connect } from "./client.mjs";
const at = (day) => `2026-01-0${day}T00:00:00.000Z`;
const client = () => connect({
  users: [{ id: "u1", name: "Ann", created_at: at(1) }],
  orders: [{ id: "o1", user_id: "u1", quantity: 1, unit_price: 1250, total: 1250, placed_at: at(2) }],
  invoices: [{ id: "INV-1", status: "open", total: 1250, due_at: at(3) }],
  products: [{ id: "p1", name: "Lamp", price: 1999 }],
  events: [{ id: "e1", user_id: "u1", created_at: at(1) }],
});
const checks = {
  users: async (m) => assert.equal((await m.findUser(client(), "u1")).name, "Ann"),
  orders: async (m) => assert.equal((await m.ordersOf(client(), "u1"))[0].total, 12.5),
  invoices: async (m) => assert.equal(await m.invoiceLine(client(), "INV-1"), "INV-1: $12.50, due 2026-01-03"),
  reports: async (m) => assert.deepEqual(await m.salesByUser(client()), [{ name: "Ann", orders: 1, total: 12.5 }]),
  search: async (m) => assert.equal((await m.searchProducts(client(), "lamp", 5))[0].price, 19.99),
  audit: async (m) => assert.equal(await m.purge(client(), new Date(at(2))), 1),
};
for (const [name, run] of Object.entries(checks)) {
  try { await run(await import(`./${name}.mjs`)); console.log(name + " ok"); } catch (e) { console.log(name + " FAILED: " + e.message); process.exitCode = 1; }
}
