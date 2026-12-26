/**
 * Reads an HTTP Range header for a resource of `size` bytes.
 * "bytes=0-499" is the first 500 bytes, "bytes=500-" is everything from byte 500, and
 * "bytes=-500" is the last 500 bytes. Commas separate several ranges.
 * Returns [{ start, end }] with both ends inclusive, in the order of the header. An end past
 * the last byte is cut to it, and a suffix longer than the resource covers all of it.
 * Ranges that select no byte ("bytes=-0", or a start at or past the size) are left out, so the
 * result can be [].
 * Returns null when the header is malformed: another unit, no ranges, an empty range between
 * commas, anything but digits, or a start after its end. One malformed range makes the whole
 * header malformed. The unit is not case sensitive. Spaces and tabs are allowed only around commas
 * and at the end.
 */
export function parseRange(header, size) {
  throw new Error("not implemented");
}
