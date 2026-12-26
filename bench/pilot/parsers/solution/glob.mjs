const escape = (c) => c.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&");
function closing(p, from, end) {
  for (let i = from; i < p.length; i++) {
    if (p[i] === "\\") i++;
    else if (p[i] === end) return i;
  }
  return -1;
}
function alternatives(body) {
  const out = [""];
  for (let i = 0; i < body.length; i++) {
    if (body[i] === "\\") out[out.length - 1] += body[i] + (body[++i] ?? "");
    else if (body[i] === ",") out.push("");
    else out[out.length - 1] += body[i];
  }
  return out;
}
function source(p) {
  let out = "";
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === "\\" && i + 1 < p.length) out += escape(p[++i]);
    else if (c === "*") {
      const starts = i === 0 || p[i - 1] === "/";
      if (p[i + 1] === "*") {
        if (starts && p[i + 2] === "/") { out += "(?:[^/]+/)*"; i += 2; continue; }
        if (starts && i + 2 === p.length) { out += i ? "[^]+" : "[^]*"; i++; continue; }
        while (p[i + 1] === "*") i++;
      }
      out += "[^/]*";
    } else if (c === "?") out += "[^/]";
    else if (c === "[") {
      const not = p[i + 1] === "!";
      const end = closing(p, i + (not ? 2 : 1), "]");
      if (end < 0) { out += "\\["; continue; }
      let set = "";
      for (let j = i + (not ? 2 : 1); j < end; j++) {
        if (p[j] === "\\") set += escape(p[++j]);
        else set += p[j] === "-" ? "-" : escape(p[j]);
      }
      out += `(?!/)[${not ? "^" : ""}${set}]`;
      i = end;
    } else if (c === "{") {
      const end = closing(p, i + 1, "}");
      if (end < 0) { out += "\\{"; continue; }
      out += "(?:" + alternatives(p.slice(i + 1, end)).map(source).join("|") + ")";
      i = end;
    } else out += escape(c);
  }
  return out;
}
export function matches(pattern, path) {
  return new RegExp(`^(?:${source(pattern)})$`).test(path);
}
