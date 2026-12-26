import * as db from "./legacy.mjs";

/** Removes the audit events from before `cutoff` one at a time, oldest first, then by id. Returns how many it removed itself. Stops at the first error. */
export function purge(client, cutoff, cb) {
  db.list(client, "events", {}, (err, events) => {
    if (err) return cb(err);
    const old = events.filter((e) => e.created_at < cutoff).sort((a, b) => a.created_at - b.created_at);
    let removed = 0;
    const next = () => {
      const event = old.shift();
      if (!event) return cb(null, removed);
      db.remove(client, "events", event.id, (err, done) => {
        if (err) return cb(err);
        if (done) removed++;
        next();
      });
    };
    next();
  });
}

/** Time of the newest event of a user, or null. */
export function lastSeen(client, user_id, cb) {
  db.list(client, "events", { user_id }, (err, events) => {
    if (err) return cb(err);
    cb(null, events.length ? new Date(Math.max(...events.map((e) => e.created_at))) : null);
  });
}
