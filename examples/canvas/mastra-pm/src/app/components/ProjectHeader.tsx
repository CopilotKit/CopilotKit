/** Neutral until the agent is asked for a colour; the design has no brand hue. */
const NEUTRAL_TILE = "#141021";

export function ProjectHeader({
  name,
  description,
  themeColor,
}: {
  name: string;
  description: string;
  /** The colour the agent set with setThemeColor, or null before it has. */
  themeColor: string | null;
}) {
  const tile = themeColor ?? NEUTRAL_TILE;
  return (
    <div className="flex min-w-0 items-center gap-3">
      <span
        aria-hidden="true"
        className="flex size-10 shrink-0 items-center justify-center rounded-[var(--ck-radius-card)] text-sm font-semibold transition-colors duration-300"
        style={{ backgroundColor: tile, color: textColorOn(tile) }}
      >
        {initials(name)}
      </span>
      <div className="min-w-0">
        <h2 className="truncate text-xl leading-7 font-medium text-[var(--ck-text-primary)]">
          {name}
        </h2>
        {description && (
          <p className="text-sm text-[var(--ck-text-secondary)]">
            {description}
          </p>
        )}
      </div>
    </div>
  );
}

function initials(name: string): string {
  const letters = name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((word) => word[0]?.toUpperCase());
  return letters.join("") || "P";
}

/** Black or white, whichever reads better on the agent-chosen theme colour. */
function textColorOn(hex: string): string {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!match) return "#ffffff";
  const [r, g, b] = match.slice(1).map((part) => {
    const channel = parseInt(part, 16) / 255;
    return channel <= 0.03928
      ? channel / 12.92
      : ((channel + 0.055) / 1.055) ** 2.4;
  });
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  // Contrast with white is 1.05 / (L + 0.05); with black, (L + 0.05) / 0.05.
  return 1.05 / (luminance + 0.05) >= (luminance + 0.05) / 0.05
    ? "#ffffff"
    : "#141021";
}
