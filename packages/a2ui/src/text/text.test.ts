import { describe, expect, it } from "vitest";
import { basicCatalog, basicCatalogV09 } from "../catalogs/basic/catalog";
import { readActionMessage } from "../processing/outbound";
import { createA2uiTextReader, splitA2uiText, stripA2uiFences } from "./fences";
import { a2uiInstructions } from "./instructions";

const create = '{"version":"1.0","createSurface":{"surfaceId":"s"}}';
const update =
  '{"version":"1.0","updateDataModel":{"surfaceId":"s","path":"/","value":{}}}';

describe("splitA2uiText", () => {
  it("separates prose from complete fence lines", () => {
    const text = `Here you go.\n\`\`\`a2ui\n${create}\n${update}\n\`\`\`\nAnything else?`;
    expect(splitA2uiText(text)).toEqual({
      prose: "Here you go.\nAnything else?",
      lines: [create, update],
    });
  });

  it("leaves a line that is still streaming for later", () => {
    const text = `Hi\n\`\`\`a2ui\n${create}\n{"version":"1.0","upd`;
    expect(splitA2uiText(text).lines).toEqual([create]);
  });

  it("ignores code fences of other languages", () => {
    const text = "```json\n{}\n```";
    expect(splitA2uiText(text)).toEqual({ prose: text, lines: [] });
    expect(stripA2uiFences(`A\n\`\`\`a2ui\n${create}\n\`\`\``)).toBe("A");
  });
});

describe("createA2uiTextReader", () => {
  it("returns each line once as the reply streams", () => {
    const reader = createA2uiTextReader();
    const first = `\`\`\`a2ui\n${create}\n`;
    expect(reader.read("r1", first).messages).toEqual([JSON.parse(create)]);
    expect(reader.read("r1", first).messages).toEqual([]);
    const second = `${first}${update}\n\`\`\``;
    expect(reader.read("r1", second).messages).toEqual([JSON.parse(update)]);
  });

  it("keeps replies apart and reads an edited reply from the start", () => {
    const reader = createA2uiTextReader();
    const text = `\`\`\`a2ui\n${create}\n\`\`\``;
    expect(reader.read("a", text).messages).toHaveLength(1);
    expect(reader.read("b", text).messages).toHaveLength(1);
    const edited = `Changed.\n${text}`;
    expect(reader.read("a", edited).messages).toHaveLength(1);
    reader.reset();
    expect(reader.read("b", text).messages).toHaveLength(1);
  });

  it("reports lines that are not JSON and keeps going", () => {
    const reader = createA2uiTextReader();
    const result = reader.read("r", `\`\`\`a2ui\n{oops\n${create}\n\`\`\``);
    expect(result.messages).toEqual([JSON.parse(create)]);
    expect(result.errors).toEqual([
      { line: "{oops", message: expect.any(String) },
    ]);
  });
});

describe("a2uiInstructions", () => {
  it("defaults to the basic catalog", () => {
    expect(a2uiInstructions()).toBe(a2uiInstructions(basicCatalog));
  });

  it("names the catalog, the v1.0 binding and every component schema", () => {
    const text = a2uiInstructions(basicCatalog);
    expect(text).toContain(`"catalogId":"${basicCatalog.id}"`);
    expect(text).toContain('"version":"1.0"');
    expect(text).toContain('{"@path":"/name"}');
    expect(text).toContain("Text supports Markdown");
    expect(text).toContain("several updateComponents messages");
    const schemas = JSON.parse(text.slice(text.lastIndexOf("\n") + 1));
    expect(Object.keys(schemas)).toEqual([...basicCatalog.components.keys()]);
  });

  it("teaches the v0.9 dialect", () => {
    const text = a2uiInstructions(basicCatalogV09, { version: "v0.9" });
    expect(text).toContain('"version":"v0.9"');
    expect(text).toContain('{"path":"/name"}');
    expect(text).not.toContain("@path");
    expect(text).not.toContain("Markdown");
  });

  it("gives a fence example the reader can read back", () => {
    const reader = createA2uiTextReader();
    const { messages, errors } = reader.read(
      "x",
      a2uiInstructions(basicCatalog),
    );
    expect(errors).toEqual([]);
    expect(messages.map((m) => Object.keys(m as object)[1])).toEqual([
      "createSurface",
      "updateComponents",
      "updateDataModel",
    ]);
  });
});

describe("readActionMessage", () => {
  it("reads an action message and rejects other text", () => {
    const message = {
      version: "1.0",
      action: { name: "go", surfaceId: "s", context: {} },
    };
    expect(readActionMessage(JSON.stringify(message))).toEqual(message);
    expect(readActionMessage("hello")).toBeUndefined();
    expect(readActionMessage('{"version":"2","action":{"name":"go"}}')).toBe(
      undefined,
    );
    expect(readActionMessage('{"version":"1.0","action":{}}')).toBeUndefined();
  });
});
