/**
 * The old API. Every function takes a client from connect() and a callback (error, result).
 * get: the record, or null when it doesn't exist.
 * list: all records of a table, ordered by id. `filter` is an object of exact matches.
 * put: stores the record and returns it. remove: true, or false when there was nothing to remove.
 * Money fields (names ending in "price" or "total") are in dollars. Dates are Date objects.
 */
import { NotFoundError } from "./client.mjs";
const money = (key) => /(price|total)$/.test(key);
const date = (key) => /_at$/.test(key);
const convert = (record, m, d) => Object.fromEntries(Object.entries(record).map(([k, v]) => [k, v === null ? v : money(k) ? m(v) : date(k) ? d(v) : v]));
const fromClient = (record) => convert(record, (v) => v / 100, (v) => new Date(v));
const toClient = (record) => convert(record, (v) => Math.round(v * 100), (v) => v.toISOString());
const call = (promise, cb) => { promise.then((value) => cb(null, value), (error) => cb(error)); };

export const get = (client, table, id, cb) => call(client.get(table, id).then(fromClient, (e) => { if (e instanceof NotFoundError) return null; throw e; }), cb);
export const list = (client, table, filter, cb) => call((async () => {
  const all = [];
  let cursor;
  do {
    const page = await client.list(table, { filter: toClient(filter), cursor });
    all.push(...page.items);
    cursor = page.next;
  } while (cursor);
  return all.map(fromClient).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
})(), cb);
export const put = (client, table, record, cb) => call(client.put(table, toClient(record)).then(fromClient), cb);
export const remove = (client, table, id, cb) => call(client.remove(table, id).then(() => true, (e) => { if (e instanceof NotFoundError) return false; throw e; }), cb);
