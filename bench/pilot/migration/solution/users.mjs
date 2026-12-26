import { NotFoundError } from "./client.mjs";
const toUser = (r) => ({ ...r, ...(r.created_at ? { created_at: new Date(r.created_at) } : {}), ...(r.updated_at ? { updated_at: new Date(r.updated_at) } : {}) });
const missing = (value) => (e) => { if (e instanceof NotFoundError) return value; throw e; };
export async function findUser(client, id) {
  const user = await client.get("users", id).catch(missing(null));
  return user && toUser(user);
}
export async function renameUser(client, id, name, now) {
  const user = await client.get("users", id).catch(missing(null));
  if (!user) throw new Error("Unknown user " + id);
  return toUser(await client.put("users", { ...user, name, updated_at: now.toISOString() }));
}
export async function removeUser(client, id) {
  return client.remove("users", id).then(() => true, missing(false));
}
