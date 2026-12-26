/**
 * Reads INI text into { section: { key: value } }. Keys before the first section go in "".
 * The "" section exists only if it has keys. Other sections exist even when empty, and a section that
 * appears again continues the earlier one.
 * Lines end with "\n" or "\r\n". Blank lines and lines whose first non-space character is ";" or
 * "#" are ignored. "[name]" starts a section. Other lines are "key = value", split at the first
 * "=". Spaces around names, keys and values are removed. A later value for a key wins.
 * In an unquoted value, a ";" or "#" at its start or after a space begins a comment, so "a = # b"
 * is empty. A value in double quotes keeps its spaces and these characters, and reads \" \\ and \n
 * as a quote, a backslash and a line end. Any other character after a backslash makes it a bad value.
 * After the closing quote only spaces and a comment may follow.
 * All values are strings. Any name is safe, including "__proto__", and becomes an own property.
 * A line without "=", an empty key, or a bad quoted value throws a SyntaxError whose message
 * includes the line number, counted from 1.
 */
export function parseIni(text) {
  throw new Error("not implemented");
}
