async function products(client) {
  const out = [];
  let cursor;
  do {
    const page = await client.list("products", { cursor });
    out.push(...page.items);
    cursor = page.next;
  } while (cursor);
  return out.sort((a, b) => (a.id < b.id ? -1 : 1)).map((p) => ({ ...p, price: p.price === null ? null : p.price / 100 }));
}
export async function searchProducts(client, text, limit) {
  return (await products(client)).filter((p) => p.name.toLowerCase().includes(text.toLowerCase())).slice(0, limit);
}
export async function productsUpTo(client, dollars) {
  return (await products(client)).filter((p) => p.price !== null && p.price <= dollars).sort((a, b) => a.price - b.price);
}
