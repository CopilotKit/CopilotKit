import { A2uiExpressionError } from "../errors";
import type { FunctionImplementation, ProtocolVersion } from "../types";
import { isRecord } from "../utils";

/**
 * What an A2UI 1.0 validation function returns. A v0.9 validation function
 * returns only the `valid` boolean.
 */
export interface ValidationResult {
  valid: boolean;
  message?: string;
  code?: string;
  severity?: "error" | "warning" | "info";
}

/** The locale formatters use when none is given, so output is the same on every machine. */
export const DEFAULT_LOCALE = "en-US";

/** The longest regex pattern `regex` compiles, in code points. */
export const MAX_REGEX_PATTERN_CODE_POINTS = 256;

/** The longest value `regex` tests, in code points. A longer value is invalid. */
export const MAX_REGEX_VALUE_CODE_POINTS = 4096;

/**
 * Coerces a resolved `DynamicBoolean` to a boolean: a boolean stays as it
 * is, a {@link ValidationResult} gives its `valid`, the string `"true"` (any
 * case) is true, a number is true when it is not 0 or NaN, anything else is
 * false.
 *
 * @param value - The resolved value.
 */
export function coerceDynamicBoolean(value: unknown) {
  if (typeof value === "boolean") return value;
  if (isRecord(value) && typeof value.valid === "boolean") return value.valid;
  if (typeof value === "string") return value.toLowerCase() === "true";
  if (typeof value === "number") return value !== 0 && !Number.isNaN(value);
  return false;
}

/**
 * Converts a value to the string A2UI shows for it: `""` for null and
 * undefined, compact JSON for objects and arrays, `String(value)` for
 * numbers and booleans, and `""` for anything JSON cannot hold.
 *
 * @param value - The value to show.
 */
export function coerceToString(value: unknown) {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  const isPrimitive =
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint";
  if (isPrimitive) return String(value);
  try {
    // oxlint-disable-next-line typescript/no-unnecessary-condition -- JSON.stringify returns undefined for a function or a symbol, though its type says string
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

const DECIMAL_NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

/** A number from a number, a boolean or a decimal string; NaN for anything else. */
function parseNumericValue(value: unknown) {
  if (typeof value === "number") return value;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value !== "string") return Number.NaN;
  const trimmed = value.trim();
  return DECIMAL_NUMBER.test(trimmed) ? Number(trimmed) : Number.NaN;
}

function optionalBound(value: unknown) {
  const bound = parseNumericValue(value);
  return Number.isNaN(bound) ? undefined : bound;
}

/** The `min` and `max` bounds of `length` and `numeric`; at least one is required. */
function bounds(name: string, args: Record<string, unknown>) {
  const min = optionalBound(args.min);
  const max = optionalBound(args.max);
  if (min === undefined && max === undefined) {
    throw new A2uiExpressionError(`${name} requires 'min' or 'max'`, name);
  }
  return { min, max };
}

function invalid(message: string) {
  return { valid: false, message };
}

function countCodePoints(text: string) {
  return Array.from(text).length;
}

const UNBOUNDED_QUANTIFIER = /^(?:[*+]|\{\d+,\})/;

/**
 * Why `pattern` is not allowed, or undefined. Rejects backreferences,
 * lookbehind, named groups, `\p{...}`, and a group that holds an unbounded
 * quantifier and is itself repeated without bound, such as `(a+)+`.
 */
function regexRejection(pattern: string) {
  if (countCodePoints(pattern) > MAX_REGEX_PATTERN_CODE_POINTS) {
    return "PATTERN_TOO_LONG";
  }
  const groups = [false];
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === "\\") {
      index += 1;
      if (/[1-9kpP]/.test(pattern[index] ?? "")) return "UNSUPPORTED_SYNTAX";
    } else if (char === "[") {
      for (
        index += 1;
        index < pattern.length && pattern[index] !== "]";
        index += 1
      ) {
        if (pattern[index] !== "\\") continue;
        index += 1;
        if (/[pP]/.test(pattern[index] ?? "")) return "UNSUPPORTED_SYNTAX";
      }
    } else if (char === "(") {
      if (pattern.startsWith("(?<", index)) return "UNSUPPORTED_SYNTAX";
      groups.push(false);
    } else if (char === ")") {
      if (groups.length < 2) return "UNSUPPORTED_SYNTAX";
      const repeatsUnbounded = groups.pop();
      const isRepeated = UNBOUNDED_QUANTIFIER.test(pattern.slice(index + 1));
      if (repeatsUnbounded && isRepeated) return "CATASTROPHIC_BACKTRACKING";
      groups[groups.length - 1] ||= repeatsUnbounded === true;
    } else if (UNBOUNDED_QUANTIFIER.test(pattern.slice(index))) {
      groups[groups.length - 1] = true;
    }
  }
  return undefined;
}

const MAX_REGEX_CACHE_ENTRIES = 256;
const regexCache = new Map<string, RegExp>();

function compileRegex(pattern: string) {
  const cached = regexCache.get(pattern);
  if (cached) return cached;
  const rejection = regexRejection(pattern);
  if (rejection) {
    throw new A2uiExpressionError(
      `Invalid or unsafe regex pattern (${rejection}): ${pattern}`,
      "regex",
    );
  }
  let compiled: RegExp;
  try {
    compiled = new RegExp(pattern, "u");
  } catch (error) {
    throw new A2uiExpressionError(
      `Invalid regex pattern (UNSUPPORTED_SYNTAX): ${pattern}`,
      "regex",
      error,
    );
  }
  if (regexCache.size >= MAX_REGEX_CACHE_ENTRIES) regexCache.clear();
  regexCache.set(pattern, compiled);
  return compiled;
}

const EMAIL = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;

/** `required`: valid when the value is not null, undefined, `""` or `[]`. */
export const RequiredImplementation: FunctionImplementation = {
  name: "required",
  returnType: "object",
  execute: ({ value }) => {
    const isEmpty =
      value === null ||
      value === undefined ||
      value === "" ||
      (Array.isArray(value) && value.length === 0);
    return isEmpty ? invalid("This field is required.") : { valid: true };
  },
};

/**
 * `regex`: valid when `value` matches `pattern` (Unicode mode, no flags).
 * Throws {@link A2uiExpressionError} for an invalid or unsafe pattern.
 */
export const RegexImplementation: FunctionImplementation = {
  name: "regex",
  returnType: "object",
  execute: ({ value, pattern }) => {
    if (typeof pattern !== "string") {
      throw new A2uiExpressionError(
        "regex requires a string 'pattern'",
        "regex",
      );
    }
    const compiled = compileRegex(pattern);
    const text = coerceToString(value);
    const isTooLong =
      text.length > MAX_REGEX_VALUE_CODE_POINTS &&
      countCodePoints(text) > MAX_REGEX_VALUE_CODE_POINTS;
    if (isTooLong) {
      return invalid("Value exceeds the maximum length for pattern matching.");
    }
    return compiled.test(text)
      ? { valid: true }
      : invalid("Value does not match required pattern.");
  },
};

/** `length`: valid when the string or list length is within `min` and `max`. */
export const LengthImplementation: FunctionImplementation = {
  name: "length",
  returnType: "object",
  execute: (args) => {
    const { min, max } = bounds("length", args);
    const { value } = args;
    const size =
      typeof value === "string" || Array.isArray(value) ? value.length : 0;
    if (min !== undefined && size < min)
      return invalid(`Minimum length is ${min}.`);
    if (max !== undefined && size > max)
      return invalid(`Maximum length is ${max}.`);
    return { valid: true };
  },
};

/** `numeric`: valid when the value is a number (or decimal string) within `min` and `max`. */
export const NumericImplementation: FunctionImplementation = {
  name: "numeric",
  returnType: "object",
  execute: (args) => {
    const { min, max } = bounds("numeric", args);
    const number = parseNumericValue(args.value);
    if (!Number.isFinite(number))
      return invalid("Value must be a valid number.");
    if (min !== undefined && number < min)
      return invalid(`Minimum value is ${min}.`);
    if (max !== undefined && number > max)
      return invalid(`Maximum value is ${max}.`);
    return { valid: true };
  },
};

/** `email`: valid when the value is an email address. */
export const EmailImplementation: FunctionImplementation = {
  name: "email",
  returnType: "object",
  execute: ({ value }) => {
    const isEmail = typeof value === "string" && EMAIL.test(value);
    if (isEmail) return { valid: true };
    return {
      valid: false,
      code: "INVALID_EMAIL",
      severity: "error",
      message: "Please enter a valid email address (e.g. user@example.com).",
    };
  },
};

/**
 * `formatString`: returns `value` as a string. The `${...}` templates in
 * `value` read the data model, so the data context interpolates them before
 * it calls this function.
 */
export const FormatStringImplementation: FunctionImplementation = {
  name: "formatString",
  returnType: "string",
  execute: ({ value }) => coerceToString(value),
};

/**
 * `and`: true when every value is true. Values coerce with
 * {@link coerceDynamicBoolean}. Needs at least two values.
 */
export const AndImplementation: FunctionImplementation = {
  name: "and",
  returnType: "boolean",
  execute: ({ values }) =>
    logicalValues("and", values).every(coerceDynamicBoolean),
};

/** `or`: true when any value is true. Needs at least two values. */
export const OrImplementation: FunctionImplementation = {
  name: "or",
  returnType: "boolean",
  execute: ({ values }) =>
    logicalValues("or", values).some(coerceDynamicBoolean),
};

/** `not`: the negated value, coerced with {@link coerceDynamicBoolean}. */
export const NotImplementation: FunctionImplementation = {
  name: "not",
  returnType: "boolean",
  execute: ({ value }) => !coerceDynamicBoolean(value),
};

function logicalValues(name: string, values: unknown) {
  if (!Array.isArray(values) || values.length < 2) {
    throw new A2uiExpressionError(`${name} requires at least 2 values`, name);
  }
  return values;
}

const SAFE_URL_PROTOCOLS = new Set(["http:", "https:", "mailto:", "tel:"]);

/**
 * `openUrl`: opens an http, https, mailto or tel URL in a new tab with
 * `noopener,noreferrer`. It does nothing without a user gesture or without
 * `window.open`. Throws {@link A2uiExpressionError} for another scheme or a
 * string that is not a URL.
 */
export const OpenUrlImplementation: FunctionImplementation = {
  name: "openUrl",
  returnType: "void",
  requiresUserActivation: true,
  execute: ({ url }, { isUserActivated }) => {
    const hasWindowOpen =
      typeof window !== "undefined" && typeof window.open === "function";
    if (!isUserActivated || !hasWindowOpen) return;
    if (typeof url !== "string" || url.trim() === "") {
      throw new A2uiExpressionError(
        "openUrl requires a string 'url'",
        "openUrl",
      );
    }
    let target: URL;
    try {
      target = new URL(url, window.location.href);
    } catch (error) {
      throw new A2uiExpressionError(
        `Invalid URL specified: ${url}`,
        "openUrl",
        error,
      );
    }
    if (!SAFE_URL_PROTOCOLS.has(target.protocol)) {
      throw new A2uiExpressionError(
        `Unsupported URL scheme: ${target.protocol}`,
        "openUrl",
      );
    }
    window.open(target.href, "_blank", "noopener,noreferrer");
  },
};

/** `locale` when `Intl` has data for it, else {@link DEFAULT_LOCALE}. */
function resolveLocale(locale: string | undefined) {
  if (!locale) return DEFAULT_LOCALE;
  try {
    return Intl.NumberFormat.supportedLocalesOf(locale).length > 0
      ? locale
      : DEFAULT_LOCALE;
  } catch {
    return DEFAULT_LOCALE;
  }
}

const numberFormats = new Map<string, Intl.NumberFormat>();
const dateFormats = new Map<string, Intl.DateTimeFormat>();
const pluralRules = new Map<string, Intl.PluralRules>();

/** The value cached under `key`, created on first use: `Intl` objects are slow to build. */
function getOrCreate<T>(cache: Map<string, T>, key: string, create: () => T) {
  const existing = cache.get(key);
  if (existing !== undefined) return existing;
  const created = create();
  cache.set(key, created);
  return created;
}

function numberFormat(locale: string, options: Intl.NumberFormatOptions) {
  return getOrCreate(
    numberFormats,
    `${locale}:${JSON.stringify(options)}`,
    // react-doctor-disable-next-line react-doctor/js-hoist-intl -- built once per locale and options, then cached
    () => new Intl.NumberFormat(locale, options),
  );
}

function digitOptions(decimals: unknown, grouping: unknown) {
  const digits = typeof decimals === "number" ? decimals : undefined;
  return {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
    useGrouping: grouping !== false,
  };
}

function createFormatNumber(locale: string) {
  return {
    name: "formatNumber",
    returnType: "string",
    execute: ({ value, decimals, grouping }) => {
      const number = parseNumericValue(value);
      if (!Number.isFinite(number)) return "";
      return numberFormat(locale, digitOptions(decimals, grouping)).format(
        number,
      );
    },
  } satisfies FunctionImplementation;
}

/** Lays out a malformed code where the locale puts a currency, as Intl refuses it. */
function formatUnknownCurrency(
  locale: string,
  number: number,
  currency: string,
  digits: Intl.NumberFormatOptions,
) {
  const parts = numberFormat(locale, {
    ...digits,
    style: "currency",
    currency: "USD",
    currencyDisplay: "code",
  }).formatToParts(number);
  return parts
    .map((part) => (part.type === "currency" ? currency : part.value))
    .join("");
}

function createFormatCurrency(locale: string) {
  return {
    name: "formatCurrency",
    returnType: "string",
    execute: ({ value, currency, decimals = 2, grouping }) => {
      const number = parseNumericValue(value);
      if (!Number.isFinite(number)) return "";
      const code = coerceToString(currency).toUpperCase();
      const digits = digitOptions(decimals, grouping);
      try {
        return numberFormat(locale, {
          ...digits,
          style: "currency",
          currency: code,
        }).format(number);
      } catch {
        return formatUnknownCurrency(locale, number, code, digits);
      }
    },
  } satisfies FunctionImplementation;
}

const DATE_TOKENS =
  /yyyy|yy|MMMM|MMM|MM|M|EEEE|E|dd|d|HH|H|hh|h|mm|ss|a|'(?:[^']|'')*'/g;
const ISO_OFFSET = /([+-])(\d{2}):?(\d{2})$/;
const WRITTEN_FIELDS =
  /^([+-]?\d{4,6})-(\d{2})-(\d{2})(?:[T ](\d{2})(?::(\d{2})(?::(\d{2}))?)?)?/;

/**
 * Reads an ISO 8601 timestamp. `shifted` holds the written wall-clock fields
 * in its UTC fields; `instant` is the real moment (a timestamp with no
 * offset counts as UTC). Null when the fields do not survive the round trip,
 * such as `2026-02-30`.
 */
function parseTimestamp(value: string) {
  const hasOffset = /(?:Z|[+-]\d{2}:?\d{2})$/.test(value);
  const instant = new Date(hasOffset ? value : `${value}Z`);
  if (Number.isNaN(instant.getTime())) return null;
  const offset = ISO_OFFSET.exec(value);
  const offsetMinutes = offset
    ? (offset[1] === "-" ? -1 : 1) *
      (Number(offset[2]) * 60 + Number(offset[3]))
    : 0;
  const shifted = new Date(instant.getTime() + offsetMinutes * 60_000);
  const written = WRITTEN_FIELDS.exec(value);
  if (!written) return null;
  const actual = [
    shifted.getUTCFullYear(),
    shifted.getUTCMonth() + 1,
    shifted.getUTCDate(),
    shifted.getUTCHours(),
    shifted.getUTCMinutes(),
    shifted.getUTCSeconds(),
  ];
  const roundTrips = actual.every(
    (field, index) =>
      written[index + 1] === undefined || Number(written[index + 1]) === field,
  );
  return roundTrips ? { shifted, instant } : null;
}

function pad(field: number) {
  return String(field).padStart(2, "0");
}

function dateOf(value: unknown) {
  if (typeof value === "number") {
    const instant = new Date(value);
    return Number.isNaN(instant.getTime())
      ? null
      : { shifted: instant, instant };
  }
  return typeof value === "string" && value !== ""
    ? parseTimestamp(value)
    : null;
}

function createFormatDate(locale: string) {
  const dateName = (date: Date, options: Intl.DateTimeFormatOptions) =>
    getOrCreate(
      dateFormats,
      `${locale}:${JSON.stringify(options)}`,
      // react-doctor-disable-next-line react-doctor/js-hoist-intl -- built once per locale and options, then cached
      () => new Intl.DateTimeFormat(locale, { ...options, timeZone: "UTC" }),
    ).format(date);
  return {
    name: "formatDate",
    returnType: "string",
    execute: ({ value, format }) => {
      const parsed = dateOf(value);
      if (!parsed) return "";
      const pattern =
        typeof format === "string" && format !== "" ? format : "yyyy-MM-dd";
      if (pattern === "ISO") return parsed.instant.toISOString();
      const date = parsed.shifted;
      const hours = date.getUTCHours();
      return pattern.replace(DATE_TOKENS, (token) => {
        switch (token) {
          case "yyyy":
            return String(date.getUTCFullYear());
          case "yy":
            return pad(date.getUTCFullYear() % 100);
          case "MMMM":
            return dateName(date, { month: "long" });
          case "MMM":
            return dateName(date, { month: "short" });
          case "MM":
            return pad(date.getUTCMonth() + 1);
          case "M":
            return String(date.getUTCMonth() + 1);
          case "EEEE":
            return dateName(date, { weekday: "long" });
          case "E":
            return dateName(date, { weekday: "short" });
          case "dd":
            return pad(date.getUTCDate());
          case "d":
            return String(date.getUTCDate());
          case "HH":
            return pad(hours);
          case "H":
            return String(hours);
          case "hh":
            return pad(hours % 12 || 12);
          case "h":
            return String(hours % 12 || 12);
          case "mm":
            return pad(date.getUTCMinutes());
          case "ss":
            return pad(date.getUTCSeconds());
          case "a":
            return hours < 12 ? "AM" : "PM";
          default:
            return token.slice(1, -1).replace(/''/g, "'");
        }
      });
    },
  } satisfies FunctionImplementation;
}

const EXACT_PLURAL_FORMS = ["zero", "one", "two"];

function createPluralize(locale: string) {
  return {
    name: "pluralize",
    returnType: "string",
    execute: (args) => {
      const number = parseNumericValue(args.value);
      const exact = EXACT_PLURAL_FORMS[number];
      const category =
        exact !== undefined && args[exact] !== undefined
          ? exact
          : Number.isFinite(number)
            ? getOrCreate(
                pluralRules,
                locale,
                // react-doctor-disable-next-line react-doctor/js-hoist-intl -- built once per locale and options, then cached
                () => new Intl.PluralRules(locale),
              ).select(number)
            : "other";
      return coerceToString(args[category] ?? args.other);
    },
  } satisfies FunctionImplementation;
}

/** `formatNumber` in {@link DEFAULT_LOCALE}: `{ value, decimals?, grouping? }`. */
export const FormatNumberImplementation = createFormatNumber(DEFAULT_LOCALE);
/** `formatCurrency` in {@link DEFAULT_LOCALE}: `{ value, currency, decimals? = 2, grouping? }`. */
export const FormatCurrencyImplementation =
  createFormatCurrency(DEFAULT_LOCALE);
/** `formatDate` in {@link DEFAULT_LOCALE}: `{ value, format }`, TR35 tokens or `"ISO"`. */
export const FormatDateImplementation = createFormatDate(DEFAULT_LOCALE);
/** `pluralize` in {@link DEFAULT_LOCALE}: `{ value, zero?, one?, two?, few?, many?, other }`. */
export const PluralizeImplementation = createPluralize(DEFAULT_LOCALE);

const VALIDATION_FUNCTIONS = [
  RequiredImplementation,
  RegexImplementation,
  LengthImplementation,
  NumericImplementation,
  EmailImplementation,
];

/** A v0.9 validation function: the same check, returning only `valid`. */
function returningBoolean(implementation: FunctionImplementation) {
  return {
    ...implementation,
    returnType: "boolean",
    execute: (args, context) =>
      coerceDynamicBoolean(implementation.execute(args, context)),
  } satisfies FunctionImplementation;
}

const VALIDATION_FUNCTIONS_V09 = VALIDATION_FUNCTIONS.map(returningBoolean);

export interface BasicFunctionOptions {
  /** BCP 47 tag for the formatters. Defaults to {@link DEFAULT_LOCALE}. */
  locale?: string;
  /**
   * `"v1.0"` (default): validation functions return a {@link ValidationResult}.
   * `"v0.9"`: they return a boolean.
   */
  version?: ProtocolVersion;
}

/**
 * Creates the basic catalog functions, keyed by name: required, regex,
 * length, numeric, email, formatString, formatNumber, formatCurrency,
 * formatDate, pluralize, openUrl, and, or, not.
 *
 * @param options - The formatter locale and the protocol version.
 * @example
 * ```ts
 * const functions = createBasicCatalogFunctions({ locale: "de-DE" });
 * functions.formatNumber.execute({ value: 1234.5 }, { isUserActivated: false }); // "1.234,5"
 * ```
 */
export function createBasicCatalogFunctions(
  options: BasicFunctionOptions = {},
) {
  const locale = resolveLocale(options.locale);
  const validators =
    options.version === "v0.9"
      ? VALIDATION_FUNCTIONS_V09
      : VALIDATION_FUNCTIONS;
  const functions: FunctionImplementation[] = [
    ...validators,
    FormatStringImplementation,
    createFormatNumber(locale),
    createFormatCurrency(locale),
    createFormatDate(locale),
    createPluralize(locale),
    OpenUrlImplementation,
    AndImplementation,
    OrImplementation,
    NotImplementation,
  ];
  return Object.fromEntries(functions.map((fn) => [fn.name, fn]));
}

/** The A2UI 1.0 basic catalog functions in {@link DEFAULT_LOCALE}, keyed by name. */
export const BASIC_FUNCTIONS = createBasicCatalogFunctions();

/** The A2UI v0.9 basic catalog functions in {@link DEFAULT_LOCALE}, keyed by name. */
export const BASIC_FUNCTIONS_V09 = createBasicCatalogFunctions({
  version: "v0.9",
});
