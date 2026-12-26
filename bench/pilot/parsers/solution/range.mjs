export function parseRange(header, size) {
  const match = /^bytes=(\S.*)$/i.exec(header);
  if (!match) return null;
  const ranges = [];
  for (const part of match[1].split(",").map((p) => p.replace(/^[ \t]+|[ \t]+$/g, ""))) {
    const [, from, to] = /^(\d*)-(\d*)$/.exec(part) ?? [];
    if (from === undefined || (!from && !to)) return null;
    if (from && to && Number(from) > Number(to)) return null;
    const start = from ? Number(from) : Math.max(0, size - Number(to));
    const end = from && to ? Math.min(Number(to), size - 1) : size - 1;
    if (start < size && start <= end) ranges.push({ start, end });
  }
  return ranges;
}
