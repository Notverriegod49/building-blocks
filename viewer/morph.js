// Updates the page in place. An element that stays keeps its scroll position,
// focus and running animation, and only what changed costs any work.
let box;
const parse = (html) => {
  box ??= document.createElement("template");
  box.innerHTML = html;
  return box.content;
};
const keyOf = (node) => node.dataset?.key;
/** Makes `from` contain what `to` contains. Children with data-key are matched by it, others by position. */
export function sync(from, to) {
  const keyed = new Map([...from.children].filter(keyOf).map((el) => [keyOf(el), el]));
  let at = from.firstChild;
  for (const next of [...to.childNodes]) {
    const key = keyOf(next);
    const match = key ? keyed.get(key) : at && !keyOf(at) ? at : null;
    if (match?.nodeName !== next.nodeName) from.insertBefore(next, at);
    else {
      if (match === at) at = at.nextSibling;
      else from.insertBefore(match, at);
      patch(match, next);
    }
  }
  while (at) {
    const next = at.nextSibling;
    at.remove();
    at = next;
  }
}
function patch(el, next) {
  if (el.nodeType !== 1) {
    if (el.nodeValue !== next.nodeValue) el.nodeValue = next.nodeValue;
    return;
  }
  for (const { name } of [...el.attributes]) if (!next.hasAttribute(name)) el.removeAttribute(name);
  for (const { name, value } of next.attributes) if (el.getAttribute(name) !== value) el.setAttribute(name, value);
  sync(el, next);
}
const drawn = new WeakMap();
export function morph(root, html) {
  if (drawn.get(root) === html) return;
  drawn.set(root, html);
  sync(root, parse(html));
}
const lists = new WeakMap();
/** The same for a long list of [key, html], one root element each. Unchanged items aren't even parsed. */
export function morphList(root, items) {
  const old = lists.get(root) ?? new Map(),
    now = new Map();
  let at = root.firstChild;
  for (const [key, html] of items) {
    let item = old.get(key);
    if (!item) item = { html, el: parse(html).firstElementChild };
    else if (item.html !== html) {
      patch(item.el, parse(html).firstElementChild);
      item.html = html;
    }
    if (item.el === at) at = at.nextSibling;
    else root.insertBefore(item.el, at);
    now.set(key, item);
  }
  while (at) {
    const next = at.nextSibling;
    at.remove();
    at = next;
  }
  lists.set(root, now);
}
