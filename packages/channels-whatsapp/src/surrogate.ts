/**
 * True when `index` falls between the high and low surrogate of one code
 * point, so slicing `text` at `index` would split the character in two and
 * leave a lone surrogate on each side.
 */
export function splitsSurrogatePair(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) return false;
  const before = text.charCodeAt(index - 1);
  const after = text.charCodeAt(index);
  return (
    before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff
  );
}
