/**
 * Fold text for forgiving client-side search: case-insensitive and
 * accent-insensitive, so "espanol" finds "Español" and Greek tonos/dialytika
 * don't block a match. The explicit combining-mark range works on every Hermes
 * version; `\p{M}` support depends on the engine.
 */
export function foldForSearch(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/ς/g, 'σ');
}

/** True if every whitespace-separated word of `query` appears in one of `fields`. */
export function matchesSearch(
  query: string,
  fields: (string | null | undefined)[],
): boolean {
  const words = foldForSearch(query).split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const haystack = foldForSearch(fields.filter(Boolean).join('\n'));
  return words.every((w) => haystack.includes(w));
}
