import * as db from "./legacy.mjs";

/** The user, or null. */
export function findUser(client, id, cb) {
  db.get(client, "users", id, cb);
}

/** Renames a user and sets updated_at to `now`, a Date. An unknown user is an error. */
export function renameUser(client, id, name, now, cb) {
  db.get(client, "users", id, (err, user) => {
    if (err) return cb(err);
    if (!user) return cb(new Error("Unknown user " + id));
    db.put(client, "users", { ...user, name, updated_at: now }, cb);
  });
}

/** Removes a user. False when there was none. */
export function removeUser(client, id, cb) {
  db.remove(client, "users", id, cb);
}
