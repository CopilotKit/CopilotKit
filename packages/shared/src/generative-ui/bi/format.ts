/**
 * How the business-intelligence components write a figure. Every BI
 * component takes raw numbers and a `format`, and writes them with these
 * helpers, so a figure reads the same in a KPI card, a ranking and a table.
 *
 * Percent takes a fraction: 0.12 is 12%. Formatting never throws: a value
 * that does not fit its format is written as it is.
 */

/** How a figure reads. */
export type FigureFormat = "number" | "currency" | "percent";

export interface FigureOptions {
  format?: FigureFormat;
  /** ISO 4217 code, for `"currency"`. Default "USD". */
  currency?: string;
  /** For a count that is not money: "deals", "days". */
  unit?: string;
  locale?: string;
}

/** A finite number. */
export function isFigure(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function withUnit(text: string, options: FigureOptions) {
  const unit = options.unit?.trim();
  return unit && (options.format ?? "number") === "number"
    ? `${text} ${unit}`
    : text;
}

/** The exact figure: $1,234,567, 42.5%, 1,234 deals. */
export function formatFigure(value: unknown, options: FigureOptions = {}) {
  if (!isFigure(value)) return value == null ? "" : String(value);
  const { format = "number", currency = "USD", locale } = options;
  try {
    switch (format) {
      case "currency":
        return new Intl.NumberFormat(locale, {
          style: "currency",
          currency,
          maximumFractionDigits: Math.abs(value) >= 100 ? 0 : 2,
        }).format(value);
      case "percent":
        return new Intl.NumberFormat(locale, {
          style: "percent",
          maximumFractionDigits: 1,
        }).format(value);
      default:
        return withUnit(
          new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(
            value,
          ),
          options,
        );
    }
  } catch {
    return String(value);
  }
}

/**
 * The figure written short where room is short: $10.2M, 1.5K deals, 42%.
 * Compact keeps one decimal, so $1.5M never reads "$2M".
 */
export function formatShort(value: unknown, options: FigureOptions = {}) {
  if (!isFigure(value)) return value == null ? "" : String(value);
  const { format = "number", currency = "USD", locale } = options;
  if (format === "percent" || Math.abs(value) < 10_000) {
    return formatFigure(value, options);
  }
  try {
    return withUnit(
      new Intl.NumberFormat(locale, {
        notation: "compact",
        minimumFractionDigits: 0,
        maximumFractionDigits: 1,
        ...(format === "currency" ? { style: "currency", currency } : {}),
      }).format(value),
      options,
    );
  } catch {
    return String(value);
  }
}

/** A relative change with its sign: +12%, −34.6%. */
export function formatChange(change: number, locale?: string) {
  return new Intl.NumberFormat(locale, {
    style: "percent",
    maximumFractionDigits: 1,
    signDisplay: "exceptZero",
  })
    .format(change)
    .replace("-", "−");
}

/**
 * A change of a rate, in percentage points: 24% to 27% is "+3 pts", never
 * "+12.5%", a percent of a percent.
 */
export function formatPoints(change: number) {
  const amount = Math.round(Math.abs(change) * 1000) / 10;
  if (amount === 0) return "0 pts";
  return `${change > 0 ? "+" : "−"}${amount} pts`;
}

/** A difference with its sign, written short: +$1.2M, −320 deals. */
export function formatDelta(difference: number, options: FigureOptions = {}) {
  if (difference === 0) return formatShort(0, options);
  const sign = difference > 0 ? "+" : "−";
  return `${sign}${formatShort(Math.abs(difference), options)}`;
}

/** Whether a move is good news, bad news or neither. */
export type Tone = "positive" | "negative" | "neutral";

/** The tone of a change: up is good unless `goodWhen` is "down". */
export function changeTone(
  change: number | undefined,
  goodWhen: "up" | "down" = "up",
): Tone {
  if (change === undefined || change === 0) return "neutral";
  return change > 0 === (goodWhen !== "down") ? "positive" : "negative";
}

/**
 * The change from `previous` to `value`: relative for an amount, a
 * difference in points for a percent. `undefined` when there is nothing to
 * compare or nothing to divide by.
 */
export function changeOf(
  value: number | undefined,
  previous: number | undefined,
  format: FigureFormat = "number",
) {
  if (!isFigure(value) || !isFigure(previous)) return undefined;
  const difference = value - previous;
  if (format === "percent") {
    return { change: difference, difference, text: formatPoints(difference) };
  }
  if (previous === 0) return undefined;
  const change = difference / Math.abs(previous);
  return { change, difference, text: formatChange(change) };
}

/** A calendar day ("2026-11-03") as a local date, else `undefined`. */
export function parseDay(value: unknown): Date | undefined {
  if (typeof value !== "string") return undefined;
  const day = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (!day) return undefined;
  const year = Number(day[1]);
  const month = Number(day[2]) - 1;
  const date = new Date(year, month, Number(day[3]));
  // The constructor rolls a day that does not exist over: "2026-02-31"
  // would become 3 March. Such a day is not a day.
  return Number.isNaN(date.getTime()) ||
    date.getFullYear() !== year ||
    date.getMonth() !== month ||
    date.getDate() !== Number(day[3])
    ? undefined
    : date;
}
