const own = (object, key, value) => Object.defineProperty(object, key, { value, enumerable: true, configurable: true, writable: true });
export function parseIni(text) {
  const out = {};
  const section = (name) => { if (!Object.hasOwn(out, name)) own(out, name, {}); return Object.getOwnPropertyDescriptor(out, name).value; };
  let current;
  text.split(/\r?\n/).forEach((raw, i) => {
    const bad = () => new SyntaxError("Invalid INI on line " + (i + 1));
    const line = raw.trim();
    if (!line || /^[;#]/.test(line)) return;
    const head = /^\[([^\]]*)\]$/.exec(line);
    if (head) { current = section(head[1].trim()); return; }
    const at = line.indexOf("=");
    const key = line.slice(0, Math.max(at, 0)).trim();
    if (!key) throw bad();
    let value = line.slice(at + 1).trim();
    if (value.startsWith('"')) {
      const quoted = /^"((?:[^"\\]|\\["\\n])*)"\s*(?:[;#].*)?$/.exec(value);
      if (!quoted) throw bad();
      value = quoted[1].replace(/\\(.)/g, (_, c) => (c === "n" ? "\n" : c));
    } else value = (" " + value).replace(/\s[;#].*$/, "").trim();
    own(current ??= section(""), key, value);
  });
  return out;
}
