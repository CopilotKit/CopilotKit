import { afterEach, describe, expect, it, vi } from "vitest";
import { A2uiExpressionError } from "../errors";
import type { FunctionContext } from "../types";
import {
  BASIC_FUNCTIONS,
  BASIC_FUNCTIONS_V09,
  MAX_REGEX_PATTERN_CODE_POINTS,
  MAX_REGEX_VALUE_CODE_POINTS,
  OpenUrlImplementation,
  coerceDynamicBoolean,
  createBasicCatalogFunctions,
} from "./basic-functions";

const passive: FunctionContext = { isUserActivated: false };
const activated: FunctionContext = { isUserActivated: true };

function call(name: string, args: Record<string, unknown>) {
  const fn = BASIC_FUNCTIONS[name];
  if (!fn) throw new Error(`no basic function ${name}`);
  return fn.execute(args, passive);
}

function callV09(name: string, args: Record<string, unknown>) {
  const fn = BASIC_FUNCTIONS_V09[name];
  if (!fn) throw new Error(`no basic function ${name}`);
  return fn.execute(args, passive);
}

describe("basic function sets", () => {
  it("holds the 14 basic catalog functions, keyed by name", () => {
    expect(Object.keys(BASIC_FUNCTIONS).sort()).toEqual([
      "and",
      "email",
      "formatCurrency",
      "formatDate",
      "formatNumber",
      "formatString",
      "length",
      "not",
      "numeric",
      "openUrl",
      "or",
      "pluralize",
      "regex",
      "required",
    ]);
  });

  it("marks only openUrl as needing a user gesture", () => {
    const gated = Object.values(BASIC_FUNCTIONS)
      .filter((fn) => fn.requiresUserActivation)
      .map((fn) => fn.name);
    expect(gated).toEqual(["openUrl"]);
  });

  it("returns booleans from v0.9 validation functions", () => {
    expect(callV09("required", { value: "" })).toBe(false);
    expect(callV09("email", { value: "a@b.co" })).toBe(true);
    expect(BASIC_FUNCTIONS_V09.required?.returnType).toBe("boolean");
  });
});

describe("required", () => {
  it.each([[null], [undefined], [""], [[]]])("is invalid for %j", (value) => {
    expect(call("required", { value })).toEqual({
      valid: false,
      message: "This field is required.",
    });
  });

  it.each([[0], [false], ["x"], [[1]]])("is valid for %j", (value) => {
    expect(call("required", { value })).toEqual({ valid: true });
  });
});

describe("regex", () => {
  it("is valid when the pattern matches and invalid when it does not", () => {
    expect(
      call("regex", { value: "abc-123", pattern: "^[a-z]+-\\d+$" }),
    ).toEqual({
      valid: true,
    });
    expect(call("regex", { value: "abc", pattern: "^\\d+$" })).toEqual({
      valid: false,
      message: "Value does not match required pattern.",
    });
  });

  it("throws an expression error for a pattern that does not compile", () => {
    expect(() => call("regex", { value: "a", pattern: "(" })).toThrow(
      A2uiExpressionError,
    );
  });

  it.each([
    ["backreference", "(a)\\1"],
    ["lookbehind", "(?<=a)b"],
    ["named group", "(?<name>a)"],
    ["unicode property", "\\p{L}"],
    ["nested unbounded quantifier", "(a+)+$"],
    ["nested quantifier in an outer group", "((a*))*"],
  ])("rejects a %s", (_, pattern) => {
    expect(() => call("regex", { value: "aaaa", pattern })).toThrow(
      A2uiExpressionError,
    );
  });

  it("accepts a repeated group without an inner unbounded quantifier", () => {
    expect(call("regex", { value: "ababx", pattern: "^(ab)+x$" })).toEqual({
      valid: true,
    });
  });

  it("rejects a pattern longer than the cap", () => {
    const pattern = "a".repeat(MAX_REGEX_PATTERN_CODE_POINTS + 1);
    expect(() => call("regex", { value: "a", pattern })).toThrow(
      /PATTERN_TOO_LONG/,
    );
  });

  it("is invalid for a value longer than the cap", () => {
    const value = "a".repeat(MAX_REGEX_VALUE_CODE_POINTS + 1);
    expect(call("regex", { value, pattern: "a" })).toEqual({
      valid: false,
      message: "Value exceeds the maximum length for pattern matching.",
    });
  });
});

describe("length", () => {
  it("checks the length of a string against min and max", () => {
    expect(call("length", { value: "ab", min: 3 })).toEqual({
      valid: false,
      message: "Minimum length is 3.",
    });
    expect(call("length", { value: "abcd", max: 3 })).toEqual({
      valid: false,
      message: "Maximum length is 3.",
    });
    expect(call("length", { value: "abc", min: 1, max: 3 })).toEqual({
      valid: true,
    });
  });

  it("counts the items of a list", () => {
    expect(call("length", { value: [1, 2], min: 2 })).toEqual({ valid: true });
  });

  it("throws when neither min nor max is given", () => {
    expect(() => call("length", { value: "a" })).toThrow(A2uiExpressionError);
  });
});

describe("numeric", () => {
  it("checks a number against min and max", () => {
    expect(call("numeric", { value: 5, min: 1, max: 10 })).toEqual({
      valid: true,
    });
    expect(call("numeric", { value: 0, min: 1 })).toEqual({
      valid: false,
      message: "Minimum value is 1.",
    });
    expect(call("numeric", { value: 11, max: 10 })).toEqual({
      valid: false,
      message: "Maximum value is 10.",
    });
  });

  it("reads a decimal string, as a number text field sends", () => {
    expect(call("numeric", { value: " 7.5 ", max: 8 })).toEqual({
      valid: true,
    });
  });

  it.each([["abc"], [""], ["0x10"], [null]])("is invalid for %j", (value) => {
    expect(call("numeric", { value, min: 0 })).toEqual({
      valid: false,
      message: "Value must be a valid number.",
    });
  });
});

describe("email", () => {
  it("is valid for an email address", () => {
    expect(call("email", { value: "user@example.com" })).toEqual({
      valid: true,
    });
  });

  it("is invalid with a code for anything else", () => {
    expect(call("email", { value: "user@example" })).toEqual({
      valid: false,
      code: "INVALID_EMAIL",
      severity: "error",
      message: "Please enter a valid email address (e.g. user@example.com).",
    });
  });
});

describe("formatString", () => {
  it("returns the interpolated value as a string", () => {
    expect(call("formatString", { value: "Hello, Ada" })).toBe("Hello, Ada");
    expect(call("formatString", { value: 42 })).toBe("42");
    expect(call("formatString", { value: null })).toBe("");
  });
});

describe("formatNumber", () => {
  it("groups and rounds in en-US by default", () => {
    expect(call("formatNumber", { value: 1234567.891, decimals: 2 })).toBe(
      "1,234,567.89",
    );
  });

  it("drops grouping when grouping is false", () => {
    expect(
      call("formatNumber", { value: 1234.5, decimals: 1, grouping: false }),
    ).toBe("1234.5");
  });

  it("returns an empty string for a value that is not a number", () => {
    expect(call("formatNumber", { value: "abc" })).toBe("");
  });

  it("uses the locale of the factory", () => {
    const functions = createBasicCatalogFunctions({ locale: "de-DE" });
    expect(
      functions.formatNumber?.execute({ value: 1234.5, decimals: 1 }, passive),
    ).toBe("1.234,5");
  });

  it("falls back to en-US for a malformed locale", () => {
    const functions = createBasicCatalogFunctions({ locale: "en_US" });
    expect(functions.formatNumber?.execute({ value: 1234 }, passive)).toBe(
      "1,234",
    );
  });
});

describe("formatCurrency", () => {
  it("formats an ISO 4217 code with two decimals by default", () => {
    expect(call("formatCurrency", { value: 1234.5, currency: "usd" })).toBe(
      "$1,234.50",
    );
  });

  it("puts a code Intl refuses where the locale puts the currency", () => {
    expect(
      call("formatCurrency", { value: 1234.56, currency: "INVALID-CURRENCY" }),
    ).toBe("INVALID-CURRENCY 1,234.56");
  });

  it("returns an empty string for a value that is not a number", () => {
    expect(call("formatCurrency", { value: Number.NaN, currency: "USD" })).toBe(
      "",
    );
  });
});

describe("formatDate", () => {
  const sunday = "2025-03-09T07:05:09";

  it.each([
    ["yyyy", "2025"],
    ["yy", "25"],
    ["MMMM", "March"],
    ["MMM", "Mar"],
    ["MM", "03"],
    ["M", "3"],
    ["EEEE", "Sunday"],
    ["E", "Sun"],
    ["dd", "09"],
    ["d", "9"],
    ["HH", "07"],
    ["H", "7"],
    ["hh", "07"],
    ["h", "7"],
    ["mm", "05"],
    ["ss", "09"],
    ["a", "AM"],
  ])("expands %s", (format, expected) => {
    expect(call("formatDate", { value: sunday, format })).toBe(expected);
  });

  it("keeps literal text and quoted text", () => {
    expect(
      call("formatDate", { value: sunday, format: "d MMM 'at' h:mm a" }),
    ).toBe("9 Mar at 7:05 AM");
  });

  it("reads the wall clock the timestamp was written with", () => {
    expect(
      call("formatDate", {
        value: "2025-01-01T23:30:00+05:30",
        format: "yyyy-MM-dd HH:mm",
      }),
    ).toBe("2025-01-01 23:30");
  });

  it("gives the UTC instant for the ISO pattern", () => {
    expect(
      call("formatDate", { value: "2025-01-01T12:00:00+02:00", format: "ISO" }),
    ).toBe("2025-01-01T10:00:00.000Z");
  });

  it("reads an epoch milliseconds number in UTC", () => {
    expect(
      call("formatDate", { value: Date.UTC(2025, 2, 9, 15, 0), format: "h a" }),
    ).toBe("3 PM");
  });

  it.each([["not a date"], ["2026-02-30"], [""], [null]])(
    "returns an empty string for %j",
    (value) => {
      expect(call("formatDate", { value, format: "yyyy" })).toBe("");
    },
  );

  it("names months and weekdays in the locale of the factory", () => {
    const functions = createBasicCatalogFunctions({ locale: "de-DE" });
    expect(
      functions.formatDate?.execute(
        { value: sunday, format: "EEEE MMMM" },
        passive,
      ),
    ).toBe("Sonntag März");
  });
});

describe("pluralize", () => {
  it("picks the plural category of the value", () => {
    expect(call("pluralize", { value: 1, one: "apple", other: "apples" })).toBe(
      "apple",
    );
    expect(call("pluralize", { value: 5, one: "apple", other: "apples" })).toBe(
      "apples",
    );
  });

  it("prefers an exact zero form when given", () => {
    expect(call("pluralize", { value: 0, zero: "none", other: "some" })).toBe(
      "none",
    );
    expect(call("pluralize", { value: 0, one: "one", other: "some" })).toBe(
      "some",
    );
  });

  it("uses other for a value that is not a number", () => {
    expect(
      call("pluralize", { value: "abc", one: "item", other: "items" }),
    ).toBe("items");
  });

  it("uses the CLDR categories of the locale", () => {
    const functions = createBasicCatalogFunctions({ locale: "pl-PL" });
    const forms = { one: "plik", few: "pliki", many: "plików", other: "pliku" };
    expect(functions.pluralize?.execute({ value: 3, ...forms }, passive)).toBe(
      "pliki",
    );
    expect(functions.pluralize?.execute({ value: 5, ...forms }, passive)).toBe(
      "plików",
    );
  });
});

describe("and, or, not", () => {
  it("combine booleans", () => {
    expect(call("and", { values: [true, true] })).toBe(true);
    expect(call("and", { values: [true, false] })).toBe(false);
    expect(call("or", { values: [false, true] })).toBe(true);
    expect(call("or", { values: [false, false] })).toBe(false);
    expect(call("not", { value: true })).toBe(false);
  });

  it("read a validation result as its valid flag", () => {
    expect(call("and", { values: [{ valid: true }, true] })).toBe(true);
    expect(call("not", { value: { valid: false, message: "x" } })).toBe(true);
  });

  it("throw when given fewer than two values", () => {
    expect(() => call("and", { values: [true] })).toThrow(A2uiExpressionError);
    expect(() => call("or", { values: "true" })).toThrow(A2uiExpressionError);
  });
});

describe("coerceDynamicBoolean", () => {
  it.each([
    ["true", true],
    ["TRUE", true],
    ["false", false],
    ["yes", false],
    [1, true],
    [0, false],
    [Number.NaN, false],
    [{}, false],
    [[true], false],
    [null, false],
  ])("coerces %j to %s", (value, expected) => {
    expect(coerceDynamicBoolean(value)).toBe(expected);
  });
});

describe("openUrl", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function spyOnOpen() {
    return vi.spyOn(window, "open").mockReturnValue(null);
  }

  it.each([
    ["https://example.com/a?b=1", "https://example.com/a?b=1"],
    ["mailto:ada@example.com", "mailto:ada@example.com"],
    ["tel:+15550100", "tel:+15550100"],
  ])("opens %s in a new tab without opener", (url, href) => {
    const open = spyOnOpen();
    OpenUrlImplementation.execute({ url }, activated);
    expect(open).toHaveBeenCalledWith(href, "_blank", "noopener,noreferrer");
  });

  it("resolves a relative URL against the page", () => {
    const open = spyOnOpen();
    OpenUrlImplementation.execute({ url: "/docs" }, activated);
    expect(open).toHaveBeenCalledWith(
      "http://localhost:3000/docs",
      "_blank",
      "noopener,noreferrer",
    );
  });

  it("does not open without a user gesture", () => {
    const open = spyOnOpen();
    OpenUrlImplementation.execute({ url: "https://example.com" }, passive);
    expect(open).not.toHaveBeenCalled();
  });

  it.each([
    ["javascript:alert(1)"],
    ["data:text/html,<b>x</b>"],
    ["file:///etc/passwd"],
  ])("refuses %s", (url) => {
    const open = spyOnOpen();
    expect(() => OpenUrlImplementation.execute({ url }, activated)).toThrow(
      A2uiExpressionError,
    );
    expect(open).not.toHaveBeenCalled();
  });

  it("refuses a url that is not a string", () => {
    const open = spyOnOpen();
    expect(() => OpenUrlImplementation.execute({ url: 42 }, activated)).toThrow(
      A2uiExpressionError,
    );
    expect(open).not.toHaveBeenCalled();
  });
});
