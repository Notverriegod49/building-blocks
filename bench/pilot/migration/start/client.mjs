/**
 * The new API. connect(data) returns a client whose methods return promises.
 *   get(table, id)       the record. Rejects with NotFoundError when it doesn't exist.
 *   list(table, { filter, cursor })   one page: { items, next }. A page has at most 3 records.
 *                        Pass `next` as `cursor` for the following page. It is undefined on the last.
 *                        Records come in no particular order.
 *   put(table, record)   stores the record under record.id and returns it.
 *   remove(table, id)    resolves to undefined. Rejects with NotFoundError when it doesn't exist.
 * Money fields (names ending in "price" or "total") are whole cents. Dates are ISO strings.
 * Records are copies, so changing one doesn't change the store.
 */
export class NotFoundError extends Error {
  constructor(table, id) { super(`${table}/${id} not found`); this.name = "NotFoundError"; }
}
const PAGE = 3;
export function connect(data, hooks = {}) {
  const tables = new Map(Object.entries(data).map(([name, records]) => [name, new Map(records.map((r) => [r.id, structuredClone(r)]))]));
  const table = (name) => tables.get(name) ?? tables.set(name, new Map()).get(name);
  const step = async (op, name, detail) => { await new Promise((resolve) => setImmediate(resolve)); hooks.before?.(op, name, detail); };
  return {
    async get(name, id) {
      await step("get", name, id);
      if (!table(name).has(id)) throw new NotFoundError(name, id);
      return structuredClone(table(name).get(id));
    },
    async list(name, { filter = {}, cursor = 0 } = {}) {
      await step("list", name, filter);
      const found = [...table(name).values()].filter((r) => Object.entries(filter).every(([k, v]) => r[k] === v)).reverse();
      const next = Number(cursor) + PAGE;
      return { items: structuredClone(found.slice(Number(cursor), next)), next: next < found.length ? String(next) : undefined };
    },
    async put(name, record) {
      await step("put", name, record);
      table(name).set(record.id, structuredClone(record));
      return structuredClone(record);
    },
    async remove(name, id) {
      await step("remove", name, id);
      if (!table(name).delete(id)) throw new NotFoundError(name, id);
    },
  };
}
