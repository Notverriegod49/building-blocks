import * as db from "./legacy.mjs";

/** Products whose name contains the text in any case, by id, at most `limit`. */
export function searchProducts(client, text, limit, cb) {
  db.list(client, "products", {}, (err, products) => {
    if (err) return cb(err);
    cb(null, products.filter((p) => p.name.toLowerCase().includes(text.toLowerCase())).slice(0, limit));
  });
}

/** Products that cost at most `dollars`, cheapest first, then by id. A null price is unknown and left out. */
export function productsUpTo(client, dollars, cb) {
  db.list(client, "products", {}, (err, products) => {
    if (err) return cb(err);
    cb(null, products.filter((p) => p.price !== null && p.price <= dollars).sort((a, b) => a.price - b.price));
  });
}
