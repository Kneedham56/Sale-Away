// Pure helpers for the photo inbox (no server or browser calls, so tests can load them).

/** Most photos one press of the button handles. */
export const MAX_PHOTOS = 300;

export type Package = { weight_oz: number | null; length_in: number | null; width_in: number | null; height_in: number | null };
export type Kind = "product" | "note" | "other";
export type Sorted = { kind: Kind; newItem: boolean; text: string };
export type Group = { products: number[]; notes: number[]; pkg: Package; noteText: string | null };

const NO_PACKAGE: Package = { weight_oz: null, length_in: null, width_in: null, height_in: null };

/**
 * "1 lb 4 oz | 12x10x4" -> 20 oz, 12 x 10 x 4 in. Anything unclear stays null: a wrong weight costs her postage.
 */
export function parseNote(text: string): Package {
  const t = text.toLowerCase().replace(/[×✕]/g, "x").replace(/,/g, " ");
  const num = "(\\d{1,3}(?:\\.\\d{1,2})?)";
  const dims = t.match(new RegExp(`(?<![\\d.])${num}\\s*(?:in|"|”)?\\s*x\\s*${num}\\s*(?:in|"|”)?\\s*x\\s*${num}(?![\\d.])`));
  const lbs = [...t.matchAll(new RegExp(`(?<![\\d.])${num}\\s*(?:lbs?|pounds?)\\b`, "g"))];
  const ozs = [...t.matchAll(new RegExp(`(?<![\\d.])${num}\\s*(?:oz|ounces?)\\b`, "g"))];
  // Two different weights on one card: don't guess which is right
  // A digit nobody could make out ("?") in the weight means the weight isn't known
  const weightPart = (dims ? t.replace(dims[0], "") : t).replace(/\S*x\S*/g, "");
  const clear = !weightPart.includes("?") && lbs.length <= 1 && ozs.length <= 1 && lbs.length + ozs.length > 0;
  const total = clear ? Math.round((Number(lbs[0]?.[1] ?? 0) * 16 + Number(ozs[0]?.[1] ?? 0)) * 100) / 100 : 0;
  const size = dims ? [dims[1], dims[2], dims[3]].map(Number) : null;
  const sizeOk = !!size && size.every((n) => n > 0 && n <= 108);
  return {
    weight_oz: total > 0 && total <= 150 * 16 ? total : null, // carriers stop at 150 lb
    length_in: sizeOk ? size![0] : null,
    width_in: sizeOk ? size![1] : null,
    height_in: sizeOk ? size![2] : null,
  };
}

/**
 * Her routine: photos of an item, then its note card. A card always closes an item. (If the very first picture is a
 * card, she's putting cards first, so a card opens an item instead.) Pictures that aren't for sale are left out.
 */
export function groupSorted(sorted: Sorted[]): { groups: Group[]; ignored: number[] } {
  const ignored: number[] = [];
  const raw: { products: number[]; notes: number[] }[] = [];
  const cardFirst = sorted.find((s) => s.kind !== "other")?.kind === "note";
  let cur = { products: [] as number[], notes: [] as number[] };
  const close = () => {
    if (cur.products.length || cur.notes.length) raw.push(cur);
    cur = { products: [], notes: [] };
  };
  sorted.forEach((s, i) => {
    if (s.kind === "other") return void ignored.push(i);
    if (s.kind === "note") {
      // A second shot of the same card belongs with the first
      if (cardFirst && cur.products.length) close();
      cur.notes.push(i);
      return;
    }
    if (!cardFirst && cur.notes.length) close();
    else if (s.newItem && cur.products.length) close();
    cur.products.push(i);
  });
  close();
  const groups = raw.map((g) => {
    const texts = g.notes.map((i) => sorted[i].text.trim()).filter(Boolean);
    const parsed = texts.map(parseNote);
    // Two cards that disagree: leave it blank and let her look
    const same = parsed.every((p) => JSON.stringify(p) === JSON.stringify(parsed[0]));
    return { ...g, pkg: parsed.length && same ? parsed[0] : NO_PACKAGE, noteText: texts.join(" / ") || null };
  });
  return { groups, ignored };
}
