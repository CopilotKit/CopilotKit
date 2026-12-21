import { A2uiExpressionError } from "../errors";
import type { DataBinding, FunctionCall, ProtocolVersion } from "../types";

/** The longest template string, in UTF-16 code units. */
export const MAX_EXPRESSION_TEMPLATE_LENGTH = 10_000;

/** The most parts (text runs, escapes and `${...}` expressions) in one template. */
export const MAX_EXPRESSION_PARTS = 1_000;

/** The deepest nesting of `${...}` blocks and call arguments. */
export const MAX_EXPRESSION_DEPTH = 100;

/**
 * One parsed part of a template: literal text or a literal value, a data
 * binding, or a function call whose args are parts too. Bindings and calls
 * use the dialect of the protocol version they were parsed for, so a
 * `DataContext` resolves them like any other dynamic value.
 */
export type ExpressionNode =
  | string
  | number
  | boolean
  | DataBinding
  | FunctionCall;

const WHITESPACE = /\s*/y;
const PATH_TOKEN = /[\p{XID_Continue}/.-]*/uy;
const SYSTEM_NAME = /@[A-Za-z_][A-Za-z0-9_]*/y;
const ARG_NAME = /[\p{XID_Start}_]\p{XID_Continue}*/uy;
const IDENTIFIER = /^[\p{XID_Start}_]\p{XID_Continue}*$/u;
const KEYWORD = /(?:true|false|null)(?!\p{XID_Continue})/uy;
const NUMBER_START = /[+-]?\.?\d/y;
const NUMBER_TOKEN = /[+-]?[\d.]*(?:[eE][+-]?\d*)?/y;
const NUMBER_LITERAL = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const STRING_ESCAPES = new Map([
  ["n", "\n"],
  ["t", "\t"],
  ["r", "\r"],
]);

class Scanner {
  pos = 0;
  constructor(readonly source: string) {}

  get done() {
    return this.pos >= this.source.length;
  }

  peek() {
    return this.source[this.pos];
  }

  take(pattern: RegExp) {
    pattern.lastIndex = this.pos;
    const found = pattern.exec(this.source);
    if (!found) return undefined;
    this.pos = pattern.lastIndex;
    return found[0];
  }

  skipWhitespace() {
    this.take(WHITESPACE);
  }
}

function fail(message: string, expression?: string): never {
  throw new A2uiExpressionError(message, expression);
}

/** The index of the `}` that closes the block whose content starts at `from`. */
function closingBrace(source: string, from: number) {
  let depth = 1;
  for (let i = from; i < source.length; i++) {
    const char = source[i];
    if (char === "{") depth++;
    else if (char === "}" && --depth === 0) return i;
    else if (char === "'" || char === '"') {
      for (i++; i < source.length && source[i] !== char; i++) {
        if (source[i] === "\\") i++;
      }
    }
  }
  return fail("Unclosed interpolation: missing '}'", source);
}

const cache = new Map<string, readonly ExpressionNode[]>();
const MAX_CACHED_TEMPLATES = 500;

/**
 * Parses a `formatString` template into its parts. `${expr}` becomes the
 * parsed expression, `\${` becomes a literal `${`, and the text between them
 * stays as strings. Empty parts are dropped. Results are cached per version
 * and template; do not mutate them.
 *
 * Grammar inside `${...}`: a JSON Pointer path (`/a/b` absolute, `a/b`
 * relative), a literal (`'text'`, `"text"`, a number, `true`, `false`,
 * `null` reads as `""`), a nested `${...}`, or a call with named args
 * (`formatNumber(value: ${/price}, decimals: 2)`, `@index(offset: 1)`).
 *
 * @param input - The template, for example `"Hello, ${/user/name}!"`.
 * @param version - The dialect of the bindings and calls in the result.
 * @throws A2uiExpressionError when the template is malformed or exceeds
 *   {@link MAX_EXPRESSION_TEMPLATE_LENGTH}, {@link MAX_EXPRESSION_PARTS} or
 *   {@link MAX_EXPRESSION_DEPTH}.
 * @example
 * ```ts
 * parseTemplate("Hi ${name}", "v1.0"); // ["Hi ", { "@path": "name" }]
 * ```
 */
export function parseTemplate(input: string, version: ProtocolVersion) {
  const key = `${version}:${input}`;
  const cached = cache.get(key);
  if (cached) return cached;
  const parts = parseParts(input, version);
  if (cache.size >= MAX_CACHED_TEMPLATES) cache.clear();
  cache.set(key, parts);
  return parts;
}

function parseParts(input: string, version: ProtocolVersion) {
  if (input.length > MAX_EXPRESSION_TEMPLATE_LENGTH) {
    fail(
      `Expression template length (${input.length}) exceeds maximum limit (${MAX_EXPRESSION_TEMPLATE_LENGTH})`,
    );
  }
  const parts: ExpressionNode[] = [];
  let pos = 0;
  while (pos < input.length) {
    if (parts.length >= MAX_EXPRESSION_PARTS) {
      fail(
        `Expression parts count exceeds maximum limit (${MAX_EXPRESSION_PARTS})`,
      );
    }
    if (input.startsWith("${", pos)) {
      const end = closingBrace(input, pos + 2);
      parts.push(parseExpression(input.slice(pos + 2, end), version, 1));
      pos = end + 1;
    } else if (input.startsWith("\\${", pos)) {
      parts.push("${");
      pos += 3;
    } else {
      const open = input.indexOf("${", pos);
      const isEscaped = open > pos && input[open - 1] === "\\";
      const end = open === -1 ? input.length : isEscaped ? open - 1 : open;
      parts.push(input.slice(pos, end));
      pos = end;
    }
  }
  return parts.filter((part) => part !== "");
}

/**
 * Parses one expression, the content of a `${...}` block.
 *
 * @param expression - The expression, for example `"formatNumber(value: ${/n})"`.
 * @param version - The dialect of the bindings and calls in the result.
 * @param depth - The nesting depth so far.
 * @throws A2uiExpressionError when the expression is malformed.
 */
export function parseExpression(
  expression: string,
  version: ProtocolVersion,
  depth = 0,
) {
  const source = expression.trim();
  if (source === "") return "";
  const scanner = new Scanner(source);
  const node = parseNode(scanner, version, depth);
  if (!scanner.done) {
    fail(
      `Unexpected characters at end of expression: '${scanner.source.slice(scanner.pos)}'`,
      expression,
    );
  }
  return node;
}

function parseNode(
  scanner: Scanner,
  version: ProtocolVersion,
  depth: number,
): ExpressionNode {
  if (depth > MAX_EXPRESSION_DEPTH) {
    fail("Max recursion depth reached in parse", scanner.source);
  }
  scanner.skipWhitespace();
  if (scanner.done) return "";
  const { source } = scanner;
  if (source.startsWith("${", scanner.pos)) {
    const end = closingBrace(source, scanner.pos + 2);
    const inner = source.slice(scanner.pos + 2, end);
    scanner.pos = end + 1;
    return parseExpression(inner, version, depth + 1);
  }
  const char = scanner.peek();
  if (char === "'" || char === '"') return parseString(scanner, char);
  NUMBER_START.lastIndex = scanner.pos;
  if (NUMBER_START.test(source)) return parseNumber(scanner);
  const keyword = scanner.take(KEYWORD);
  if (keyword !== undefined) {
    return keyword === "true" ? true : keyword === "false" ? false : "";
  }
  const token = scanner.take(char === "@" ? SYSTEM_NAME : PATH_TOKEN);
  if (token === undefined) {
    fail("Invalid identifier starting with '@' in expression", source);
  }
  scanner.skipWhitespace();
  if (scanner.peek() === "(") return parseCall(token, scanner, version, depth);
  if (token.startsWith("@")) {
    fail(`Expected '(' after function name '${token}'`, source);
  }
  if (!token) return "";
  return version === "v1.0" ? { "@path": token } : { path: token };
}

function parseCall(
  name: string,
  scanner: Scanner,
  version: ProtocolVersion,
  depth: number,
) {
  if (name && !name.startsWith("@") && !IDENTIFIER.test(name)) {
    fail(`Invalid function name '${name}'`, scanner.source);
  }
  scanner.pos++;
  scanner.skipWhitespace();
  const args: [string, ExpressionNode][] = [];
  while (!scanner.done && scanner.peek() !== ")") {
    const argName = scanner.take(ARG_NAME) ?? "";
    scanner.skipWhitespace();
    if (scanner.peek() !== ":") {
      fail(
        `Expected ':' after argument name '${argName}' in function '${name}'`,
        scanner.source,
      );
    }
    if (!argName) {
      fail(
        `Expected argument name before ':' in function '${name}'`,
        scanner.source,
      );
    }
    scanner.pos++;
    args.push([argName, parseNode(scanner, version, depth + 1)]);
    scanner.skipWhitespace();
    if (scanner.peek() === ",") {
      scanner.pos++;
      scanner.skipWhitespace();
    }
  }
  if (scanner.peek() !== ")") {
    fail(`Expected ')' after function arguments for '${name}'`, scanner.source);
  }
  scanner.pos++;
  // fromEntries defines own properties, so an arg named `__proto__` stays data.
  const argMap = Object.fromEntries(args);
  return version === "v1.0"
    ? { "@call": name, args: argMap }
    : { call: name, args: argMap };
}

function parseString(scanner: Scanner, quote: string) {
  const { source } = scanner;
  let value = "";
  for (let i = scanner.pos + 1; i < source.length; i++) {
    const char = source[i]!;
    if (char === quote) {
      scanner.pos = i + 1;
      return value;
    }
    if (char === "\\" && i + 1 < source.length) {
      const next = source[++i]!;
      value += STRING_ESCAPES.get(next) ?? next;
    } else {
      value += char;
    }
  }
  return fail(`Unclosed string literal: missing closing ${quote}`, source);
}

function parseNumber(scanner: Scanner) {
  const text = scanner.take(NUMBER_TOKEN) ?? "";
  if (!NUMBER_LITERAL.test(text)) {
    fail(`Invalid number literal: '${text}'`, scanner.source);
  }
  const value = Number(text);
  if (!Number.isFinite(value)) {
    fail(`Number literal is out of range: '${text}'`, scanner.source);
  }
  return value === 0 ? 0 : value;
}
