/**
 * Fills a template from `data`.
 *   {{name}}      the value with & < > " ' replaced by &amp; &lt; &gt; &quot; &#39;
 *   {{{name}}}    the value as it is
 *   {{#if name}}...{{else}}...{{/if}}   the first part when the value is truthy, otherwise the
 *                 second. {{else}} is optional, and blocks can be nested.
 *                 An empty array counts as false.
 * A name can be a path such as user.address.city. Spaces inside the braces are allowed. Only own
 * properties count, so {{constructor}} is missing unless the data has it. Missing, null and
 * undefined values print nothing. 0 and false are printed. Values are never read as templates.
 * An unclosed or unopened block, or an {{else}} outside a block or after another {{else}} of
 * the same block, throws a SyntaxError, even in a part that isn't printed.
 */
export function render(template, data) {
  throw new Error("not implemented");
}
