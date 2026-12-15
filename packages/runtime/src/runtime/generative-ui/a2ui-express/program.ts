import { childIdsAtRefs } from "@copilotkit/shared";
import type { A2UIComponentNode } from "@copilotkit/shared";
import { hasOwnKey, isRecord } from "@copilotkit/shared/generative-ui";
import type { Signatures } from "./catalog";

type Fields = Record<string, unknown>;

// Hold a partial token between chunks. Quoted text, including triple-quoted
// strings, is one token even when it contains delimiters or line breaks.
const tokenPattern =
  /[ \t\r]+|\n|#[^\n]*|r?"""(?:\\[\s\S]|(?!""")[^\\])*"""|r?"(?!"")(?:\\.|[^"\\\n])*"|\$[\w~./-]*|(?!r")[a-zA-Z_]\w*|-?\d[\d.eE+-]*|[()[\]{},:=?;]/y;
const identifier = /^[A-Za-z_]\w*$/;

function safeKey(key: string) {
  if (key === "__proto__" || key === "constructor" || key === "prototype") {
    throw new Error("Invalid Express key " + key);
  }
  return key;
}

function stringValue(token: string): string {
  const raw = token.startsWith("r");
  const quoted = raw ? token.slice(1) : token;
  const width = quoted.startsWith('"""') ? 3 : 1;
  const body = quoted.slice(width, -width);
  if (raw) return body;
  // Triple quotes allow newlines and unescaped quotes.
  const json =
    width === 1
      ? quoted
      : '"' +
        body.replace(/\\.|"|\n|\r|\t/g, (part) =>
          part.startsWith("\\") ? part : JSON.stringify(part).slice(1, -1),
        ) +
        '"';
  const value: unknown = JSON.parse(json);
  if (typeof value !== "string") throw new Error("Expected a string");
  return value;
}

function writeData(data: Fields, path: string, value: unknown) {
  const keys = path
    .slice(2)
    .split("/")
    .map((key) => safeKey(key.replaceAll("~1", "/").replaceAll("~0", "~")));
  let cursor = data;
  for (const key of keys.slice(0, -1)) {
    const child = cursor[key];
    const next = hasOwnKey(cursor, key) && isRecord(child) ? child : {};
    cursor[key] = next;
    cursor = next;
  }
  cursor[keys.at(-1)!] = value;
}

/** One tool call or fence. Parse each completed statement once. */
export class Program {
  private readonly nodes = new Map<string, A2UIComponentNode>();
  private readonly data: Fields = {};
  private surfaceId?: string;
  private buffer = "";
  private tokens: string[] = [];
  private index = 0;
  private depth = 0;

  constructor(private readonly definitions: Signatures) {}

  feed(chunk: string, final = false) {
    this.buffer += chunk;
    // There is nothing to publish until a statement can be complete.
    if (!final && !/[)\]}\n;]/.test(chunk)) return false;
    let offset = 0;
    let changed = false;
    while (offset < this.buffer.length) {
      tokenPattern.lastIndex = offset;
      const token = tokenPattern.exec(this.buffer)?.[0];
      if (!token) {
        if (!final) break;
        throw new Error(
          "Invalid Express token near " +
            this.buffer.slice(offset, offset + 32),
        );
      }
      const end = offset + token.length;
      // Identifiers, numbers, comments and empty strings can still grow.
      if (
        !final &&
        end === this.buffer.length &&
        !/^[()[\]{},:=?;\n]$/.test(token)
      )
        break;
      offset = end;
      if (token.startsWith("#") || /^[ \t\r]/.test(token)) continue;
      const separator = token === "\n" || token === ";";
      if (!separator) this.tokens.push(token);
      if ("([{".includes(token)) this.depth++;
      if (")]}".includes(token)) this.depth--;
      if (this.depth < 0 || this.depth > 64)
        throw new Error("Invalid Express nesting");
      if (
        this.depth === 0 &&
        (separator || ")]}".includes(token)) &&
        this.tokens.length
      ) {
        this.statement();
        changed = true;
      }
    }
    this.buffer = this.buffer.slice(offset);
    if (final && this.tokens.length) this.statement();
    return changed && this.nodes.has("root");
  }

  private take() {
    const token = this.tokens[this.index++];
    if (token === undefined) throw new Error("Incomplete Express statement");
    return token;
  }

  private accept(token: string) {
    if (this.tokens[this.index] !== token) return false;
    this.index++;
    return true;
  }

  private expect(token: string) {
    if (!this.accept(token)) throw new Error("Expected " + token);
  }

  private statement() {
    const name = this.take();
    if (name === "surface" && this.accept("(")) {
      if (
        this.surfaceId !== undefined ||
        this.nodes.size ||
        Object.keys(this.data).length
      )
        throw new Error("Expected one surface");
      const id = this.take();
      if (!id.startsWith('"')) throw new Error("Expected surface id");
      this.surfaceId = stringValue(id);
      this.expect(")");
    } else {
      this.expect("=");
      if (name.startsWith("$/")) {
        writeData(this.data, name, this.value("data"));
      } else {
        if (!identifier.test(name)) throw new Error("Expected component id");
        this.component(safeKey(name), this.take());
      }
    }
    if (this.index !== this.tokens.length)
      throw new Error("Unexpected token " + this.take());
    this.tokens = [];
    this.index = 0;
  }

  private list(end: string, item: (index: number) => void) {
    let index = 0;
    while (!this.accept(end)) {
      item(index++);
      if (!this.accept(",")) {
        this.expect(end);
        return;
      }
    }
  }

  private args(id: string, names: string[], extra = false) {
    const args: Fields = {};
    this.expect("(");
    this.list(")", (index) => {
      const named = this.tokens[this.index + 1] === "=";
      const key = named ? this.take() : names[index];
      if (named) this.expect("=");
      if (!key || (!extra && !names.includes(key)) || hasOwnKey(args, key)) {
        throw new Error("Invalid or duplicate argument " + (key ?? index + 1));
      }
      if (!this.accept("_")) args[safeKey(key)] = this.value(id + "_" + key);
    });
    return args;
  }

  private component(id: string, name: string) {
    const component = this.definitions.components.get(name);
    if (!component) throw new Error("Unknown component " + name);
    if (this.nodes.has(id)) throw new Error("Duplicate component " + id);
    const node: A2UIComponentNode = { id, component: name };
    this.nodes.set(id, node);
    const props = this.args(id, component.names);
    for (const [key, value] of Object.entries(props)) {
      const property = component.properties[key];
      const ref = isRecord(property) ? property.$ref : undefined;
      if (
        ref === "common_types.json#/$defs/Action" &&
        isRecord(value) &&
        hasOwnKey(value, "@call")
      ) {
        node[key] = { functionCall: value };
      } else if (key === "checks" && Array.isArray(value)) {
        node["@checks"] = value.map((check: unknown) => {
          if (
            isRecord(check) &&
            isRecord(check.condition) &&
            isRecord(check.condition.args)
          ) {
            check.condition.args.value ??= props.value;
          }
          return check;
        });
      } else node[key] = value;
    }
    return id;
  }

  private value(id: string): unknown {
    const token = this.take();
    if (token.startsWith('"') || token.startsWith('r"'))
      return stringValue(token);
    if (token.startsWith("$")) return { "@path": token.slice(1) };
    if (/^[-\d]/.test(token)) {
      const number: unknown = JSON.parse(token);
      if (!Number.isFinite(number)) throw new Error("Invalid number");
      return number;
    }
    switch (token) {
      case "null":
        return null;
      case "true":
        return true;
      case "false":
        return false;
      case "[": {
        const values: unknown[] = [];
        this.list("]", (index) => values.push(this.value(id + "_" + index)));
        return values;
      }
      case "{": {
        const map: Fields = {};
        this.list("}", () => {
          const key = this.take();
          const name = key.startsWith('"') ? stringValue(key) : key;
          this.expect(":");
          map[safeKey(name)] = this.value(id + "_" + name);
        });
        return map;
      }
      case "Event":
        return { event: this.args(id, ["name", "context", "userMessage"]) };
      case "_template": {
        const { path, componentId } = this.args(id, ["path", "componentId"]);
        if (
          !isRecord(path) ||
          typeof path["@path"] !== "string" ||
          typeof componentId !== "string"
        )
          throw new Error("Expected _template(binding, child)");
        return { path: path["@path"], componentId };
      }
      case "?": {
        const name = this.take();
        const fn = this.definitions.functions.get(name);
        if (!fn) throw new Error("Unknown check " + name);
        const names = [...fn.names.filter((key) => key !== "value"), "message"];
        const { message, ...args } =
          this.tokens[this.index] === "(" ? this.args(id, names) : {};
        return {
          condition: { "@call": name, args },
          message:
            message ??
            name.charAt(0).toUpperCase() + name.slice(1) + " check failed",
        };
      }
    }
    if (!identifier.test(token)) throw new Error("Expected a value");
    if (this.tokens[this.index] !== "(") return safeKey(token);
    if (this.definitions.components.has(token))
      return this.component(id, token);
    const fn = this.definitions.functions.get(token);
    if (!fn) throw new Error("Unknown function " + token);
    return { "@call": token, args: this.args(id, fn.names, fn.extra) };
  }

  document(catalogId: string) {
    return [
      {
        version: "1.0",
        createSurface: {
          surfaceId: this.surfaceId ?? "main",
          catalogId,
          components: [...this.nodes.values()],
          ...(Object.keys(this.data).length
            ? { dataModel: structuredClone(this.data) }
            : {}),
        },
      },
    ];
  }

  finish() {
    this.feed("", true);
    if (!this.nodes.has("root")) throw new Error("Expected a root component");
    for (const node of this.nodes.values()) {
      const definition = this.definitions.components.get(node.component)!;
      for (const id of childIdsAtRefs(node, definition.refs)) {
        if (!this.nodes.has(id)) throw new Error("Missing component " + id);
      }
    }
  }
}
