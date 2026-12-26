/**
 * on(type, fn) adds a listener and returns a function that removes that one registration, and does
 * nothing when called again. The same function can be added several times, and then runs that often.
 * once(type, fn) runs it for the next event only, even when it emits the same type itself.
 * emit(type, ...args) calls the listeners in the order they were added and returns how many ran.
 * Listeners added while it runs wait for the next event. A listener removed before its turn doesn't
 * run. When listeners throw, the others still run, and emit then throws the first error.
 */
export class Emitter {
  #listeners = new Map();
  on(type, fn) { return this.#add(type, { fn, once: false }); }
  once(type, fn) { return this.#add(type, { fn, once: true }); }
  #add(type, entry) {
    if (!this.#listeners.has(type)) this.#listeners.set(type, []);
    this.#listeners.get(type).push(entry);
    return () => this.#remove(type, entry);
  }
  #remove(type, entry) {
    const list = this.#listeners.get(type);
    const at = list.indexOf(entry);
    if (at >= 0) list.splice(at, 1);
  }
  emit(type, ...args) {
    const errors = [];
    let ran = 0;
    for (const entry of [...(this.#listeners.get(type) ?? [])]) {
      if (!this.#listeners.get(type).includes(entry)) continue;
      if (entry.once) this.#remove(type, entry);
      ran++;
      try { entry.fn(...args); } catch (e) { errors.push(e); }
    }
    if (errors.length) throw errors[0];
    return ran;
  }
}
