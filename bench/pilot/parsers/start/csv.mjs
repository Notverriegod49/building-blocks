/**
 * Rows of a CSV text, each an array of strings. The separator is a comma.
 * Rows end with "\n" or "\r\n". A line end after the last row adds no row, and "" has no rows.
 * An empty line in between is a row with one empty field. Spaces are kept.
 * A field that starts with a double quote runs to the closing quote. Inside it, commas and
 * line ends are kept exactly as they are, and two double quotes stand for one.
 * A quote elsewhere in an unquoted field is an ordinary character.
 * A missing closing quote, or any text between a closing quote and the next comma or line
 * end, throws a SyntaxError.
 */
export function parseCsv(text) {
  throw new Error("not implemented");
}
