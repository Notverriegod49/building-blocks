// True when the whole path matches the pattern. Paths use "/" and matching is case sensitive.
//   *       any characters except "/", including none
//   ?       one character except "/"
//   **      as a whole path segment: any number of segments, including none, so "a/**/b"
//           matches "a/b" and "a/x/y/b". "a/**" matches everything below a, but not "a" itself.
//           Inside a longer segment, "**" means the same as "*".
//   [abc]   one of these characters. Ranges such as [a-z] work, and [!abc] is any other
//           character. Neither ever matches "/".
//   {a,b}   either alternative. Alternatives can hold the other wildcards, but not braces.
//   \       the next character is ordinary.
// Every other character stands for itself, including ".", "+", "(" and "$". A "[" or "{" that is
// never closed also stands for itself.
export function matches(pattern, path) {
  throw new Error("not implemented");
}
