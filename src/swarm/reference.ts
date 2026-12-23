import { redactSecrets } from "../security.js";
import type { SwarmRecord } from "../types.js";

export const MAX_REFERENCE_ITEMS = 100;
/** Characters of reference material in one prompt, about 6,000 tokens. */
export const MAX_REFERENCE_CHARS = 24_000;

export interface ReferenceItem {
  /** Position in reference_material. Tasks name items by it. */
  index: number;
  text: string;
  /** Set when the end of the text was left out. */
  omitted_characters?: number;
}

/** What one prompt shows of the user's reference material: every item, or only the named ones. */
export function references(sw: Pick<SwarmRecord, "reference_material">, indices?: number[]): ReferenceItem[] | undefined {
  const all = sw.reference_material ?? [];
  const picked = [...new Set(indices ?? all.keys())].filter(index => all[index] !== undefined).sort((a, b) => a - b);
  if (!picked.length) return undefined;
  // Redact before cutting, because half a secret no longer looks like one.
  const items = picked.map(index => ({ index, text: redactSecrets(all[index]) }));
  // Short items stay whole. Long ones share what is left.
  const shares = new Map<number, number>();
  let room = MAX_REFERENCE_CHARS, left = items.length;
  for (const { index, text } of [...items].sort((a, b) => a.text.length - b.text.length)) {
    const share = Math.min(text.length, Math.floor(room / left--));
    shares.set(index, share);
    room -= share;
  }
  return items.map(({ index, text }) => {
    const shown = text.slice(0, shares.get(index)).replace(/[\uD800-\uDBFF]$/, "");
    return { index, text: shown, ...(shown.length < text.length ? { omitted_characters: text.length - shown.length } : {}) };
  });
}

/** An error message when a task names an item that doesn't exist. */
export function unknownReference(sw: Pick<SwarmRecord, "reference_material">, indices: number[] = []): string | undefined {
  const count = sw.reference_material?.length ?? 0;
  const bad = indices.find(index => !Number.isInteger(index) || index < 0 || index >= count);
  return bad === undefined ? undefined : `reference_material has no item ${bad}. ${count ? `Use indices from 0 to ${count - 1}.` : "This swarm has none."}`;
}
