const ENTITIES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
function lookup(data, path) {
  let value = data;
  for (const key of path.split(".")) {
    if (value === null || value === undefined || !Object.hasOwn(Object(value), key)) return undefined;
    value = value[key];
  }
  return value;
}
export function render(template, data) {
  const TAG = /\{\{\{\s*([^{}\s]+)\s*\}\}\}|\{\{\s*#if\s+([^{}\s]+)\s*\}\}|\{\{\s*(\/if|else)\s*\}\}|\{\{\s*([^{}\s#/]+)\s*\}\}/g;
  const stack = [];
  let out = "", at = 0;
  const on = () => stack.every((b) => b.show);
  for (const match of template.matchAll(TAG)) {
    const [tag, raw, condition, word, name] = match;
    if (on()) out += template.slice(at, match.index);
    at = match.index + tag.length;
    if (condition) {
      const value = lookup(data, condition);
      const show = Array.isArray(value) ? value.length > 0 : Boolean(value);
      stack.push({ show, other: !show, seen: false });
    } else if (word === "else") {
      const block = stack.at(-1);
      if (!block || block.seen) throw new SyntaxError("Unexpected {{else}}");
      block.seen = true;
      block.show = block.other;
    } else if (word) {
      if (!stack.pop()) throw new SyntaxError("Unexpected {{/if}}");
    } else if (on()) {
      const text = String(lookup(data, raw ?? name) ?? "");
      out += raw ? text : text.replace(/[&<>"']/g, (c) => ENTITIES[c]);
    }
  }
  if (stack.length) throw new SyntaxError("Missing {{/if}}");
  return out + template.slice(at);
}
