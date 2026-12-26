/**
 * A cache that holds at most `capacity` entries. When it is full, adding a new key removes the
 * key that was used least recently. get() and set() count as use. has() and peek() don't.
 * Any value can be stored, including undefined. set() returns the cache. delete() returns whether
 * the key was there. keys() goes from least to most recently used.
 * A capacity that isn't a positive integer throws a RangeError.
 */
export class LRU {
  #map = new Map();
  constructor(capacity) {
    if (!Number.isInteger(capacity) || capacity < 1) throw new RangeError("Invalid capacity");
    this.capacity = capacity;
  }
  get size() { return this.#map.size; }
  has(key) { return this.#map.has(key); }
  peek(key) { return this.#map.get(key); }
  get(key) {
    if (!this.#map.has(key)) return undefined;
    const value = this.#map.get(key);
    this.#map.delete(key);
    this.#map.set(key, value);
    return value;
  }
  set(key, value) {
    this.#map.delete(key);
    if (this.#map.size >= this.capacity) this.#map.delete(this.#map.keys().next().value);
    this.#map.set(key, value);
    return this;
  }
  delete(key) { return this.#map.delete(key); }
  keys() { return [...this.#map.keys()]; }
}
