/**
 * Milliseconds in a duration such as "1h30m", "2d 4h" or "1.5s".
 * Units: d, h, m, s, ms, in lower case. Each may appear once, and larger units come first.
 * Spaces are allowed around the text and between parts, but not between a number and its unit.
 * Only the last part may have a decimal fraction, with digits on both sides of the point.
 * One leading "-" makes the whole duration negative. The result is rounded to a whole
 * millisecond, halves away from zero, and is never -0.
 * Anything else, including "" and a number without a unit, throws a RangeError.
 */
export function parseDuration(text) {
  throw new Error("not implemented");
}
