import type { Message } from "@ag-ui/client";
import { describe, expect, it } from "vitest";
import { ɵisMessageFenceSurfaceId, ɵsplitMessageFences } from "../fences";

// The fence rules of the runtime producer (`StandardUIProducer`, text
// path): the renderers must find each fence's surface by the same id.

describe("ɵsplitMessageFences", () => {
  it("gives the first UI fence the message id and the next ones <id>-<n>", () => {
    const content = [
      "Intro",
      "```a2ui",
      "{}",
      "```",
      "Middle",
      '```ui language="openui"',
      "x",
      "```",
      "  ```a2ui",
      "{}",
      "  ```",
      "Outro",
    ].join("\n");

    expect(ɵsplitMessageFences(content, "m1")).toEqual([
      { kind: "markdown", text: "Intro\n" },
      { kind: "fence", surfaceId: "m1" },
      { kind: "markdown", text: "Middle\n" },
      { kind: "fence", surfaceId: "m1-1" },
      { kind: "fence", surfaceId: "m1-2" },
      { kind: "markdown", text: "Outro" },
    ]);
  });

  it("uses the surface attribute of a fence, and still counts the fence", () => {
    const content = '```a2ui surface="cart"\n{}\n```\n```a2ui\n{}\n```\n';

    expect(ɵsplitMessageFences(content, "m1")).toEqual([
      { kind: "fence", surfaceId: "cart" },
      { kind: "fence", surfaceId: "m1-1" },
    ]);
  });

  it("shows two fences with the same surface id once, at the first", () => {
    const content =
      "```a2ui surface='cart'\n{}\n```\nmid\n```a2ui surface=cart\n{}\n```\n";

    expect(ɵsplitMessageFences(content, "m1")).toEqual([
      { kind: "fence", surfaceId: "cart" },
      { kind: "markdown", text: "mid\n" },
    ]);
  });

  it("keeps other code blocks and a ui fence with no language as prose", () => {
    const content = "```ts\nconst a = 1;\n```\n```ui\nx\n```\n";

    expect(ɵsplitMessageFences(content, "m1")).toEqual([
      { kind: "markdown", text: content },
    ]);
  });

  it("hides the body of a fence that is still streaming", () => {
    expect(ɵsplitMessageFences('Hi\n```a2ui\n{"half', "m1")).toEqual([
      { kind: "markdown", text: "Hi\n" },
      { kind: "fence", surfaceId: "m1" },
    ]);
  });
});

describe("ɵisMessageFenceSurfaceId", () => {
  const twoFences = [
    "```a2ui",
    "{}",
    "```",
    "```a2ui surface=cart",
    "{}",
    "```",
    "",
  ].join("\n");
  const userFence = ["```a2ui", "{}", "```", ""].join("\n");
  const messages: Message[] = [
    { id: "u1", role: "user", content: userFence },
    { id: "m1", role: "assistant", content: twoFences },
    { id: "m2", role: "assistant", content: "No UI here." },
  ];

  it("matches the surface of each UI fence of an assistant message", () => {
    expect(ɵisMessageFenceSurfaceId("m1", messages)).toBe(true);
    expect(ɵisMessageFenceSurfaceId("cart", messages)).toBe(true);
  });

  it("does not match a message with no such fence, or a user message", () => {
    expect(ɵisMessageFenceSurfaceId("m1-2", messages)).toBe(false);
    expect(ɵisMessageFenceSurfaceId("m2", messages)).toBe(false);
    expect(ɵisMessageFenceSurfaceId("u1", messages)).toBe(false);
    expect(ɵisMessageFenceSurfaceId("tc1", messages)).toBe(false);
  });
});
