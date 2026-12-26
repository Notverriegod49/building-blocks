import * as db from "./legacy.mjs";

/** Text such as "INV-1: $12.50, due 2026-01-31", or null when there is no such invoice. */
export function invoiceLine(client, id, cb) {
  db.get(client, "invoices", id, (err, invoice) => {
    if (err) return cb(err);
    if (!invoice) return cb(null, null);
    cb(null, `${invoice.id}: $${invoice.total.toFixed(2)}, due ${invoice.due_at.toISOString().slice(0, 10)}`);
  });
}

/** Ids of open invoices that were due before `now`, by id. */
export function overdue(client, now, cb) {
  db.list(client, "invoices", { status: "open" }, (err, invoices) => {
    if (err) return cb(err);
    cb(null, invoices.filter((i) => i.due_at < now).map((i) => i.id));
  });
}

/** Marks an invoice as paid and returns the dollars that were due: 0 when it was already paid. */
export function payInvoice(client, id, now, cb) {
  db.get(client, "invoices", id, (err, invoice) => {
    if (err) return cb(err);
    if (!invoice) return cb(new Error("Unknown invoice " + id));
    if (invoice.status === "paid") return cb(null, 0);
    db.put(client, "invoices", { ...invoice, status: "paid", paid_at: now }, (err) => (err ? cb(err) : cb(null, invoice.total)));
  });
}
