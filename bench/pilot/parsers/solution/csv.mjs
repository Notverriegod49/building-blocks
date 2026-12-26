export function parseCsv(text) {
  const rows = [];
  let row = [], i = 0;
  while (i < text.length) {
    let field = "";
    if (text[i] === '"') {
      for (i++; ; i++) {
        if (i >= text.length) throw new SyntaxError("Missing closing quote");
        if (text[i] !== '"') field += text[i];
        else if (text[i + 1] === '"') { field += '"'; i++; }
        else break;
      }
      i++;
      if (i < text.length && text[i] !== "," && text[i] !== "\n" && !text.startsWith("\r\n", i)) throw new SyntaxError("Text after closing quote");
    } else {
      while (i < text.length && text[i] !== "," && text[i] !== "\n" && !text.startsWith("\r\n", i)) field += text[i++];
    }
    row.push(field);
    if (text[i] === ",") {
      i++;
      if (i < text.length) continue;
      row.push("");
    } else i += text[i] === "\r" ? 2 : 1;
    rows.push(row);
    row = [];
  }
  return rows;
}
