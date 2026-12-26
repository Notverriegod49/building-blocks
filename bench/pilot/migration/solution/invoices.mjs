import { NotFoundError } from "./client.mjs";
const find = (client, id) => client.get("invoices", id).catch((e) => { if (e instanceof NotFoundError) return null; throw e; });
export async function invoiceLine(client, id) {
  const invoice = await find(client, id);
  return invoice && `${invoice.id}: $${(invoice.total / 100).toFixed(2)}, due ${new Date(invoice.due_at).toISOString().slice(0, 10)}`;
}
export async function overdue(client, now) {
  const all = [];
  let cursor;
  do {
    const page = await client.list("invoices", { filter: { status: "open" }, cursor });
    all.push(...page.items);
    cursor = page.next;
  } while (cursor);
  return all.filter((i) => new Date(i.due_at) < now).map((i) => i.id).sort();
}
export async function payInvoice(client, id, now) {
  const invoice = await find(client, id);
  if (!invoice) throw new Error("Unknown invoice " + id);
  if (invoice.status === "paid") return 0;
  await client.put("invoices", { ...invoice, status: "paid", paid_at: now.toISOString() });
  return invoice.total / 100;
}
