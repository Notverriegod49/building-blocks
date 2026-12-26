/**
 * True when two values have the same content.
 * NaN equals NaN, and 0 equals -0. Arrays equal only arrays, with the same length and items.
 * Dates compare by time, and two invalid dates are equal. Maps and Sets ignore order. Their keys and Set items compare
 * by identity, Map values by content. Other objects need the same prototype and the same own
 * enumerable string keys, so { a: undefined } differs from {}. Functions compare by identity.
 * Objects that contain themselves work.
 */
export function equal(a, b, seen = new Map()) {
  if (a === b || (a !== a && b !== b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
  if (seen.get(a)?.has(b)) return true;
  if (!seen.has(a)) seen.set(a, new Set());
  seen.get(a).add(b);
  if (a instanceof Date) return Object.is(a.getTime(), b.getTime());
  if (a instanceof Set) return a.size === b.size && [...a].every((item) => b.has(item));
  if (a instanceof Map) return a.size === b.size && [...a].every(([key, value]) => b.has(key) && equal(value, b.get(key), seen));
  if (Array.isArray(a) && a.length !== b.length) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && equal(a[key], b[key], seen));
}
