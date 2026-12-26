/**
 * Runs `worker(item, index)` for every item, at most `limit` at a time, and starts them in order.
 * Resolves to the results in the order of the items. After the first failure no further item
 * starts, and once the running ones have settled the promise rejects with that first error.
 * A worker may return a plain value or throw. `items` can be any iterable.
 */
export async function mapLimit(items, limit, worker) {
  const list = [...items];
  const results = new Array(list.length);
  let next = 0, failed = false, error;
  const lane = async () => {
    while (next < list.length && !failed) {
      const index = next++;
      try { results[index] = await worker(list[index], index); }
      catch (e) { if (!failed) { failed = true; error = e; } }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, list.length) }, lane));
  if (failed) throw error;
  return results;
}

/**
 * Calls `fn(attempt)` until it succeeds, at most `attempts` times, counted from 1. Waits `delay`
 * milliseconds after the first failure and twice as long after each further one, but not after the last.
 * Rejects with the last error. Stops at once when `retryable(error)` is false.
 */
export async function retry(fn, { attempts = 3, delay = 100, retryable = () => true, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  for (let attempt = 1; ; attempt++) {
    try { return await fn(attempt); }
    catch (e) {
      if (attempt >= attempts || !retryable(e)) throw e;
      await sleep(delay * 2 ** (attempt - 1));
    }
  }
}
