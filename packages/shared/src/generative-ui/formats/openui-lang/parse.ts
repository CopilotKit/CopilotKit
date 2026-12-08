import { toError } from "../../thrown";

/**
 * One value of an OpenUI Lang statement, the right side of `name = ...`.
 *
 * - `call` is `Name(args)`: a component, or any other call. The parser does
 *   not check the name. Named args (`key=value`) come after the positional
 *   args and are in `named`, which is left out when there are none.
 * - `action` is `@Name(args)`, for example `@ToAssistant("hi")`, with
 *   `named` as for a call.
 * - `ref` is a name or a member path: `a.b.c` is `{ path: ["a", "b", "c"] }`.
 * - `variable` is `$name`, with the name without `$`.
 *
 * @experimental
 */
export type OpenUILangValue =
  | { kind: "string"; value: string }
  | { kind: "number"; value: number }
  | { kind: "boolean"; value: boolean }
  | { kind: "null"; value: null }
  | { kind: "array"; items: OpenUILangValue[] }
  | { kind: "object"; entries: Array<[string, OpenUILangValue]> }
  | {
      kind: "call";
      name: string;
      args: OpenUILangValue[];
      named?: Array<[string, OpenUILangValue]>;
    }
  | {
      kind: "action";
      name: string;
      args: OpenUILangValue[];
      named?: Array<[string, OpenUILangValue]>;
    }
  | { kind: "ref"; path: string[] }
  | { kind: "variable"; name: string };

/**
 * One statement: `name = value`, or `$name = value` for a variable.
 *
 * @experimental
 */
export interface OpenUILangStatement {
  /** The name on the left side, without `$`. */
  name: string;
  /** True when the left side is a variable (`$name`). */
  isVariable: boolean;
  value: OpenUILangValue;
}

/**
 * The result of {@link parseStatement}. `statement` is `null` for a line
 * that is not a statement: an empty line, or a `//` comment.
 *
 * @experimental
 */
export type OpenUILangParseResult =
  | { ok: true; statement: OpenUILangStatement | null }
  | { ok: false; reason: string };

type Token =
  | { type: "name"; text: string; column: number }
  | { type: "variable"; text: string; column: number }
  | { type: "string"; text: string; value: string; column: number }
  | { type: "number"; text: string; value: number; column: number }
  | { type: "punct"; text: string; column: number };

/** The longest part of the line that a reason quotes. */
const MAX_QUOTE = 40;

const LEFT_SIDE = /^\$?[A-Za-z_][A-Za-z0-9_]*\s*=/;
const NAME = /^[A-Za-z_][A-Za-z0-9_]*/;
const NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/;
const OPERATOR = /^[-*/%<>!=&|^~]+/;
const PUNCT = "()[]{},:.@";
const CLOSERS: Record<string, string> = { ")": "(", "]": "[", "}": "{" };
const ESCAPES: Record<string, string> = {
  '"': '"',
  "'": "'",
  "\\": "\\",
  "/": "/",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
};

/** Quotes a part of the line, cut to {@link MAX_QUOTE} characters. */
function quote(text: string) {
  const short =
    text.length > MAX_QUOTE ? `${text.slice(0, MAX_QUOTE)}...` : text;
  return `"${short}"`;
}

/**
 * Reads one line of OpenUI Lang into a statement. It never throws: a line
 * that does not parse gives `{ ok: false, reason }`, with a short reason
 * that the model can read. A reason names the problem and, where it helps,
 * the column (1 is the first character of the line).
 *
 * Not supported: ternaries (`a ? b : c`), `+`, and every other operator.
 *
 * @experimental
 * @param line - One line of the program, with or without the newline.
 * @example
 * ```ts
 * parseStatement('title = Text("Hi")');
 * // { ok: true, statement: { name: "title", isVariable: false,
 * //   value: { kind: "call", name: "Text", args: [{ kind: "string", value: "Hi" }] } } }
 * parseStatement("// a comment"); // { ok: true, statement: null }
 * parseStatement("x = a ? b : c"); // { ok: false, reason: "ternaries ... are not supported ..." }
 * ```
 */
export function parseStatement(line: string) {
  let result: OpenUILangParseResult;
  try {
    result = { ok: true, statement: readStatement(line) };
  } catch (error) {
    result = { ok: false, reason: toError(error).message };
  }
  return result;
}

function readStatement(line: string) {
  const trimmed = line.trim();
  const isSkipped = trimmed === "" || trimmed.startsWith("//");
  if (isSkipped) return null;
  const leading = line.length - line.trimStart().length;
  const left = LEFT_SIDE.exec(trimmed);
  if (left === null) throw new Error(leftSideReason(trimmed));
  const head = left[0];
  const isVariable = head.startsWith("$");
  const name = head.slice(isVariable ? 1 : 0, head.indexOf("=")).trim();
  const tokens = tokenize(line, leading + head.length);
  if (tokens.length === 0) {
    throw new Error(`the value after "=" is missing`);
  }
  const parser = { tokens, position: 0 };
  const value = parseValue(parser);
  const rest = parser.tokens[parser.position];
  if (rest !== undefined) throw new Error(trailingReason(rest));
  const statement: OpenUILangStatement = { name, isVariable, value };
  return statement;
}

function leftSideReason(trimmed: string) {
  const equals = trimmed.indexOf("=");
  if (equals === -1) {
    return 'a statement must look like "name = Expression"; "=" is missing';
  }
  const left = trimmed.slice(0, equals).trim();
  if (left === "") return 'the name before "=" is missing';
  return `${quote(left)} is not a valid name; a name is letters, digits and "_", does not start with a digit, and may start with "$"`;
}

function trailingReason(token: Token) {
  const opener = CLOSERS[token.text];
  if (token.type === "punct" && opener !== undefined) {
    return `"${token.text}" at column ${token.column} has no matching "${opener}"`;
  }
  return `unexpected ${quote(token.text)} at column ${token.column}; a statement holds one value`;
}

/** Splits `line` from `start` into tokens. Throws with the reason. */
function tokenize(line: string, start: number) {
  const tokens: Token[] = [];
  let index = start;
  while (index < line.length) {
    const char = line.charAt(index);
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }
    const token = readToken(line, index);
    tokens.push(token);
    index += token.text.length;
  }
  return tokens;
}

function readToken(line: string, index: number) {
  const char = line.charAt(index);
  const column = index + 1;
  const rest = line.slice(index);
  if (char === '"' || char === "'") return readString(line, index);
  if (char === "$") {
    const name = NAME.exec(rest.slice(1));
    if (name === null) {
      throw new Error(`"$" at column ${column} must be followed by a name`);
    }
    const token: Token = { type: "variable", text: `$${name[0]}`, column };
    return token;
  }
  const name = NAME.exec(rest);
  if (name !== null) {
    const token: Token = { type: "name", text: name[0], column };
    return token;
  }
  const number = NUMBER.exec(rest);
  if (number !== null) return readNumber(line, index, number[0]);
  // A single "=" names an arg: key=value. "==" and "=>" stay operators.
  const isEquals = char === "=" && !/^=[=>]/.test(rest);
  if (PUNCT.includes(char) || isEquals) {
    const token: Token = { type: "punct", text: char, column };
    return token;
  }
  throw new Error(unsupportedReason(rest, column));
}

function unsupportedReason(rest: string, column: number) {
  const char = rest.charAt(0);
  if (char === "?") {
    return `ternaries ("a ? b : c") are not supported (column ${column}); write the value itself`;
  }
  if (char === "+") {
    return `"+" is not supported (column ${column}); write the whole string or number as one literal`;
  }
  const operator = OPERATOR.exec(rest);
  if (operator !== null) {
    return `operator ${quote(operator[0])} is not supported (column ${column})`;
  }
  return `unexpected character "${char}" at column ${column}`;
}

function readNumber(line: string, index: number, text: string) {
  const column = index + 1;
  const after = line.charAt(index + text.length);
  const isGlued = /[A-Za-z0-9_.]/.test(after);
  if (isGlued) {
    const word = /^[-A-Za-z0-9_.]+/.exec(line.slice(index));
    throw new Error(
      `${quote(word === null ? text : word[0])} at column ${column} is not a valid number`,
    );
  }
  const token: Token = { type: "number", text, value: Number(text), column };
  return token;
}

/** Reads a string in double or single quotes, with JSON escapes. */
function readString(line: string, index: number) {
  const quoteChar = line.charAt(index);
  const column = index + 1;
  let value = "";
  let cursor = index + 1;
  while (cursor < line.length) {
    const char = line.charAt(cursor);
    if (char === quoteChar) {
      const text = line.slice(index, cursor + 1);
      const token: Token = { type: "string", text, value, column };
      return token;
    }
    if (char !== "\\") {
      value += char;
      cursor += 1;
      continue;
    }
    const escape = readEscape(line, cursor);
    value += escape.value;
    cursor += escape.length;
  }
  throw new Error(`the string at column ${column} has no closing ${quoteChar}`);
}

/** Reads the escape that starts with the backslash at `index`. */
function readEscape(line: string, index: number) {
  const code = line.charAt(index + 1);
  if (code === "u") {
    const hex = line.slice(index + 2, index + 6);
    if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
      throw new Error(
        `"\\u" at column ${index + 1} needs four hex digits, like "\\u00e9"`,
      );
    }
    return { value: String.fromCharCode(parseInt(hex, 16)), length: 6 };
  }
  const value = ESCAPES[code];
  if (value === undefined) {
    throw new Error(
      `"\\${code}" at column ${index + 1} is not a valid escape in a string`,
    );
  }
  return { value, length: 2 };
}

type Parser = { tokens: Token[]; position: number };

function next(parser: Parser) {
  const token = parser.tokens[parser.position];
  parser.position += 1;
  return token;
}

function peek(parser: Parser) {
  return parser.tokens[parser.position];
}

/** The next token when it is the punctuation `text`, or null. */
function peekPunct(parser: Parser, text: string) {
  const token = peek(parser);
  const isMatch =
    token !== undefined && token.type === "punct" && token.text === text;
  return isMatch ? token : null;
}

// The return type is written because the function calls itself, and
// TypeScript cannot infer the type of a recursive function.
function parseValue(parser: Parser): OpenUILangValue {
  const token = next(parser);
  if (token === undefined) {
    throw new Error("the line ends where a value is expected");
  }
  switch (token.type) {
    case "string":
      return { kind: "string", value: token.value };
    case "number":
      return { kind: "number", value: token.value };
    case "variable":
      return { kind: "variable", name: token.text.slice(1) };
    case "name":
      return parseNamed(parser, token.text);
    case "punct":
      return parsePunct(parser, token);
  }
}

function parseNamed(parser: Parser, name: string) {
  const open = peekPunct(parser, "(");
  if (open !== null) {
    parser.position += 1;
    const value: OpenUILangValue = {
      kind: "call",
      name,
      ...parseCallArgs(parser, open),
    };
    return value;
  }
  const literal = readKeyword(name);
  if (literal !== null) return literal;
  const path = [name];
  let dot = peekPunct(parser, ".");
  while (dot !== null) {
    parser.position += 1;
    const part = next(parser);
    if (part === undefined || part.type !== "name") {
      throw new Error(`"." at column ${dot.column} must be followed by a name`);
    }
    path.push(part.text);
    dot = peekPunct(parser, ".");
  }
  const value: OpenUILangValue = { kind: "ref", path };
  return value;
}

function readKeyword(name: string) {
  let value: OpenUILangValue | null = null;
  if (name === "true") value = { kind: "boolean", value: true };
  if (name === "false") value = { kind: "boolean", value: false };
  if (name === "null") value = { kind: "null", value: null };
  return value;
}

function parsePunct(parser: Parser, token: Token) {
  let value: OpenUILangValue;
  switch (token.text) {
    case "[":
      value = {
        kind: "array",
        items: parseList(parser, token, "]", parseValue),
      };
      return value;
    case "{":
      value = {
        kind: "object",
        entries: parseList(parser, token, "}", parseEntry),
      };
      return value;
    case "@":
      return parseAction(parser, token);
    default:
      throw new Error(
        `unexpected "${token.text}" at column ${token.column}; a value is expected here`,
      );
  }
}

function parseAction(parser: Parser, at: Token) {
  const name = next(parser);
  if (name === undefined || name.type !== "name") {
    throw new Error(
      `"@" at column ${at.column} must be followed by an action name, like @ToAssistant("hi")`,
    );
  }
  const open = peekPunct(parser, "(");
  if (open === null) {
    throw new Error(
      `the action "@${name.text}" at column ${at.column} needs arguments in "(...)"`,
    );
  }
  parser.position += 1;
  const value: OpenUILangValue = {
    kind: "action",
    name: name.text,
    ...parseCallArgs(parser, open),
  };
  return value;
}

type CallArg = { key?: Token; column: number; value: OpenUILangValue };

/** One arg of a call: `value`, or `key=value` for a named arg. */
function parseCallArg(parser: Parser) {
  const key = peek(parser);
  const equals = parser.tokens[parser.position + 1];
  const isNamed =
    key?.type === "name" && equals?.type === "punct" && equals.text === "=";
  const column = key?.column ?? 0;
  if (!isNamed) {
    const arg: CallArg = { column, value: parseValue(parser) };
    return arg;
  }
  parser.position += 2;
  const arg: CallArg = { key, column, value: parseValue(parser) };
  return arg;
}

/**
 * The args of a call after its "(": the positional args, then the named
 * args. Throws when a positional arg comes after a named one, or when a
 * name is given two times.
 */
function parseCallArgs(parser: Parser, open: Token) {
  const args: OpenUILangValue[] = [];
  const named: Array<[string, OpenUILangValue]> = [];
  for (const { key, column, value } of parseList(
    parser,
    open,
    ")",
    parseCallArg,
  )) {
    if (key === undefined) {
      if (named.length > 0) {
        throw new Error(
          `the arg at column ${column} has no name, but it comes after a named arg; put the named args last`,
        );
      }
      args.push(value);
      continue;
    }
    if (named.some(([name]) => name === key.text)) {
      throw new Error(
        `the arg "${key.text}" at column ${column} is given two times`,
      );
    }
    named.push([key.text, value]);
  }
  return named.length > 0 ? { args, named } : { args };
}

function parseEntry(parser: Parser) {
  const key = next(parser);
  const isKey =
    key !== undefined && (key.type === "name" || key.type === "string");
  if (!isKey) {
    const where = key === undefined ? "" : ` at column ${key.column}`;
    throw new Error(`an object key must be a name or a string${where}`);
  }
  if (peekPunct(parser, ":") === null) {
    throw new Error(
      `the key ${quote(key.text)} at column ${key.column} must be followed by ":"`,
    );
  }
  parser.position += 1;
  const entry: [string, OpenUILangValue] = [
    key.type === "string" ? key.value : key.text,
    parseValue(parser),
  ];
  return entry;
}

/**
 * Reads the items after `open` up to `close`, separated by commas. A
 * trailing comma is allowed, and the list may be empty.
 */
function parseList<T>(
  parser: Parser,
  open: Token,
  close: string,
  parseItem: (parser: Parser) => T,
) {
  const items: T[] = [];
  const unclosed = `"${open.text}" at column ${open.column} is not closed with "${close}"`;
  while (peekPunct(parser, close) === null) {
    if (peek(parser) === undefined) throw new Error(unclosed);
    items.push(parseItem(parser));
    const separator = peek(parser);
    if (separator === undefined) throw new Error(unclosed);
    if (peekPunct(parser, ",") !== null) {
      parser.position += 1;
      continue;
    }
    if (peekPunct(parser, close) === null) {
      throw new Error(
        `expected "," or "${close}" at column ${separator.column}, found ${quote(separator.text)}`,
      );
    }
  }
  next(parser);
  return items;
}
