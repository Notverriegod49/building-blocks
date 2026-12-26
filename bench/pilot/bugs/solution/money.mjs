/** Amounts are whole cents. */

/**
 * Splits an amount by weights such as [1, 1, 2], and the parts always add up to it. Each part is
 * its exact share rounded toward zero. The cents left over go one each to the parts with the largest
 * fractions, the earlier part first on a tie. A part with weight 0 gets nothing. A negative amount gives
 * the negated split of the positive one, without -0. No weights, a negative one or a sum of 0 throws a RangeError.
 */
export function split(amount, weights) {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (!weights.length || weights.some((w) => w < 0) || sum <= 0) throw new RangeError("Invalid weights");
  const total = Math.abs(amount);
  const parts = weights.map((w) => Math.floor((total * w) / sum));
  const order = weights.map((w, i) => ({ i, rest: (total * w) % sum })).sort((a, b) => b.rest - a.rest || a.i - b.i);
  let left = total - parts.reduce((a, b) => a + b, 0);
  for (const { i } of order) if (left > 0 && weights[i] > 0) { parts[i]++; left--; }
  return amount < 0 ? parts.map((p) => (p ? -p : 0)) : parts;
}

/** Text such as "$1,234.50" or "-$0.05". */
export function format(cents) {
  const digits = String(Math.abs(cents)).padStart(3, "0");
  const dollars = digits.slice(0, -2).replace(/\B(?=(\d{3})+$)/g, ",");
  return `${cents < 0 ? "-" : ""}$${dollars}.${digits.slice(-2)}`;
}
