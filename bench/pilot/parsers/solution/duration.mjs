const UNITS = { d: 86400000, h: 3600000, m: 60000, s: 1000, ms: 1 };
const ORDER = Object.keys(UNITS);
export function parseDuration(text) {
  const bad = () => new RangeError("Invalid duration: " + text);
  const match = /^\s*(-?)((?:\d+(?:\.\d+)?(?:ms|[dhms])\s*)+)$/.exec(text);
  if (!match) throw bad();
  const parts = [...match[2].matchAll(/(\d+(?:\.\d+)?)(ms|[dhms])/g)];
  let sum = 0, last = -1;
  parts.forEach(([, number, unit], i) => {
    const at = ORDER.indexOf(unit);
    if (at <= last || (number.includes(".") && i < parts.length - 1)) throw bad();
    last = at;
    sum += Number(number) * UNITS[unit];
  });
  const rounded = Math.round(sum);
  return match[1] && rounded ? -rounded : rounded;
}
