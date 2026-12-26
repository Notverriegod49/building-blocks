import { check, eq, throws } from "./_check.mjs";
const load = (file, name) => async (...args) => (await import(`./${file}.mjs`))[name](...args);
const d = load("duration", "parseDuration"), csv = load("csv", "parseCsv"), r = load("range", "parseRange");
const g = load("glob", "matches"), t = load("template", "render"), ini = load("ini", "parseIni");
const same = (module, name, fn, args, want) => check(module, name, async () => eq(await fn(...args), want));
const bad = (module, name, fn, args, type) => check(module, name, () => throws(() => fn(...args), type));

same("duration", "all units with spaces", d, [" 1d 2h 3m 4s 5ms "], 93784005);
same("duration", "fraction in the last part", d, ["1m1.5s"], 61500);
same("duration", "negative", d, ["-1h30m"], -5400000);
same("duration", "halves round away from zero", d, ["-2.5ms"], -3);
same("duration", "no negative zero", d, ["-0s"], 0);
for (const text of ["", "5", "1m1h", "1h1h", "1.5h30m", "1 h", "1.h", ".5h", "1H", "--1h", "- 1h", "1h-5m"]) bad("duration", `rejects "${text}"`, d, [text], "RangeError");

same("csv", "empty text", csv, [""], []);
same("csv", "blank line and CRLF", csv, ["a\r\n\r\nb"], [["a"], [""], ["b"]]);
same("csv", "quoted line ends", csv, ['"a\r\nb",c'], [["a\r\nb", "c"]]);
same("csv", "doubled quotes", csv, ['"say ""hi""",""""'], [['say "hi"', '"']]);
same("csv", "trailing comma", csv, ["a,\n,"], [["a", ""], ["", ""]]);
same("csv", "quote inside an unquoted field and kept spaces", csv, [' a"b" , c'], [[' a"b" ', " c"]]);
same("csv", "empty quoted last field", csv, ['a,""'], [["a", ""]]);
bad("csv", "missing closing quote", csv, ['a,"b'], "SyntaxError");
bad("csv", "text after a closing quote", csv, ['"a"b,c'], "SyntaxError");
bad("csv", "space after a closing quote", csv, ['"a" ,c'], "SyntaxError");

same("range", "several ranges", r, ["bytes=0-0 , 5-,\t-2", 10], [{ start: 0, end: 0 }, { start: 5, end: 9 }, { start: 8, end: 9 }]);
same("range", "end is cut", r, ["bytes=5-99", 10], [{ start: 5, end: 9 }]);
same("range", "long suffix", r, ["bytes=-99", 10], [{ start: 0, end: 9 }]);
same("range", "selects nothing", r, ["bytes=10-,-0", 10], []);
same("range", "empty resource", r, ["bytes=0-,-5", 0], []);
same("range", "unit in any case", r, ["BYTES=1-2", 10], [{ start: 1, end: 2 }]);
for (const header of ["items=0-1", "bytes=", "bytes=-", "bytes=1-2,,3-4", "bytes=5-4", "bytes=0-1,x", "bytes= 0-1", "bytes=0 -1", "bytes=1-2-3", "0-1"]) same("range", `malformed "${header}"`, r, [header, 10], null);

for (const [pattern, path, want] of [
  ["**/b", "b", true], ["a/**/b", "a/b", true], ["a/**/b", "a/x/y/b", true], ["a/**/b", "a/xb", false],
  ["a/**", "a/b/c", true], ["a/**", "a", false], ["**", "a/b", true], ["a**c", "abbc", true], ["a**c", "a/c", false],
  ["?.js", "a.js", true], ["?.js", ".js", false], ["a?b", "a/b", false], ["a.js", "axjs", false],
  ["[a-c]x", "bx", true], ["[!a-c]x", "bx", false], ["[!a-c]x", "dx", true], ["a[!b]c", "a/c", false],
  ["*.{js,ts}", "a.ts", true], ["*.{js,ts}", "a.css", false], ["{a*,b?}/c", "axx/c", true], ["{a*,b?}/c", "bxx/c", false],
  ["\\*", "*", true], ["\\*", "a", false], ["a+(b)$", "a+(b)$", true], ["[ab", "[ab", true], ["{a,b", "{a,b", true],
  ["A", "a", false], ["*", "", true], ["a|b", "a", false],
]) same("glob", `${pattern} on "${path}"`, g, [pattern, path], want);

same("template", "escapes", t, ["{{x}}|{{{x}}}", { x: `<a href="b">'&` }], `&lt;a href=&quot;b&quot;&gt;&#39;&amp;|<a href="b">'&`);
same("template", "paths and spaces", t, ["{{ a.b.c }}", { a: { b: { c: 1 } } }], "1");
same("template", "missing values", t, ["[{{a.b}}{{n}}{{constructor}}{{s.toString}}]", { n: null, s: {} }], "[]");
same("template", "0 and false", t, ["{{a}}{{b}}", { a: 0, b: false }], "0false");
same("template", "nested blocks", t, ["{{#if a}}A{{#if b}}B{{else}}C{{/if}}{{else}}D{{/if}}", { a: 1 }], "AC");
same("template", "hidden outer part", t, ["{{#if a}}A{{#if b}}B{{else}}C{{/if}}{{else}}D{{/if}}", { b: 1 }], "D");
same("template", "empty array", t, ["{{#if a}}yes{{else}}no{{/if}}", { a: [] }], "no");
same("template", "values are not templates", t, ["{{{a}}}{{b}}", { a: "{{b}}", b: "$&" }], "{{b}}$&amp;");
for (const text of ["{{#if a}}x", "x{{/if}}", "{{else}}", "{{#if a}}{{else}}{{else}}{{/if}}", "{{#if a}}{{#if b}}{{/if}}"]) bad("template", `rejects ${text}`, t, [text, {}], "SyntaxError");

const own = (value) => JSON.parse(JSON.stringify(value));
check("ini", "sections, comments and CRLF", async () => eq(own(await ini("x=1\r\n; c\r\n # c\r\n[ a ]\r\nk = v = w\r\n[b]\r\n[a]\r\nk=2\r\nj=")), { "": { x: "1" }, a: { k: "2", j: "" }, b: {} }));
check("ini", "inline comments", async () => eq(own(await ini("[a]\nx = 1 ; c\ny = a;b#c\nz = # c")), { a: { x: "1", y: "a;b#c", z: "" } }));
check("ini", "quoted values", async () => eq(own(await ini('[a]\nx = " a ; b "  # c\ny = "\\"\\\\\\n"')), { a: { x: " a ; b ", y: '"\\\n' } }));
check("ini", "__proto__ is an ordinary name", async () => {
  const out = await ini("[__proto__]\npolluted = yes\n[a]\n__proto__ = 1");
  eq([Object.hasOwn(out, "__proto__"), Object.hasOwn(out.a, "__proto__"), {}.polluted], [true, true, undefined]);
});
check("ini", "no empty section without keys", async () => eq(Object.keys(await ini("\n; c\n")), []));
for (const [text, line] of [["[a]\nnope", 2], ["= 1", 1], ['a="x', 1], ['\n\na="x" y', 3], ['a="\\t"', 1]]) check("ini", `reports line ${line} of ${JSON.stringify(text)}`, async () => {
  try { await ini(text); } catch (e) { eq([e.name, new RegExp(`\\b${line}\\b`).test(e.message)], ["SyntaxError", true]); return; }
  throw new Error("did not throw");
});
