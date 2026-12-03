import type { CSSProperties } from "react";

/** The red, green and blue channels of a six-digit hex colour, or null. */
export function hexToRgb(
  hex: string | null | undefined,
): [number, number, number] | null {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex ?? "");
  if (!match) return null;
  return [
    parseInt(match[1], 16),
    parseInt(match[2], 16),
    parseInt(match[3], 16),
  ];
}

/**
 * How a board column wears the theme colour: a solid bar along its top edge
 * and a wash over the glass, strongest under the heading and fading to a
 * faint tint over the cards. The wash stays light (at most 18%) so headings
 * and the secondary text on the glass keep their contrast with any colour,
 * and the cards stay white. No theme colour, no tint.
 */
export function columnTint(
  themeColor: string | null | undefined,
): CSSProperties | undefined {
  const rgb = hexToRgb(themeColor);
  if (!rgb) return undefined;
  const [r, g, b] = rgb;
  return {
    backgroundImage: `linear-gradient(to bottom, rgba(${r}, ${g}, ${b}, 0.18), rgba(${r}, ${g}, ${b}, 0.06) 6rem)`,
    boxShadow: `inset 0 4px 0 rgb(${r}, ${g}, ${b})`,
  };
}
