import { describe, expect, it } from "vitest";
import { ɵapplyA2UIBasicCatalogChanges as change } from "../a2ui-basic-catalog";

describe("ɵapplyA2UIBasicCatalogChanges", () => {
  describe("Text", () => {
    it("turns a caption into a Caption, without variant and weight", () => {
      expect(
        change({
          id: "t",
          component: "Text",
          text: "Updated",
          variant: "caption",
          weight: 1,
        }),
      ).toEqual({ id: "t", component: "Caption", text: "Updated" });
    });

    it.each([
      ["h1", "2xl"],
      ["h2", "xl"],
      ["h3", "lg"],
      ["h4", "md"],
      ["h5", "sm"],
    ])("turns a v0.9 %s heading into a Title of size %s", (variant, size) => {
      expect(
        change({ id: "t", component: "Text", text: "Hi", variant, weight: 2 }),
      ).toEqual({ id: "t", component: "Title", text: "Hi", size });
    });

    it.each([
      ["a heading", "## Your flights"],
      ["a deep heading", "###### Notes"],
      ["an indented heading", "   # Title"],
      ["a bullet list", "- Oslo\n- Rome"],
      ["a star list", "* Oslo"],
      ["a plus list", "+ Oslo"],
      ["an ordered list", "1. Oslo\n2. Rome"],
      ["an ordered list with a parenthesis", "1) Oslo"],
      ["a quote", "> Said"],
      ["a backtick fence", "```js\nx\n```"],
      ["a tilde fence", "~~~\nx\n~~~"],
      ["a block after a first line", "Flights:\n- Oslo"],
    ])("turns text with %s into Markdown", (_name, text) => {
      expect(
        change({
          id: "t",
          component: "Text",
          text,
          variant: "body",
          weight: 1,
        }),
      ).toEqual({ id: "t", component: "Markdown", text });
    });

    it.each([
      ["inline Markdown", "**Bold** and *italic*"],
      ["a hash with no space", "#hashtag"],
      ["seven hashes", "####### Not a heading"],
      ["a code-indented heading", "    # code"],
      ["a dash with no space", "-5 degrees"],
      ["a number with no dot", "2026 flights"],
    ])("keeps a Text with %s", (_name, text) => {
      const node = { id: "t", component: "Text", text, weight: 1 };

      expect(change(node)).toBe(node);
    });

    it("keeps a Text whose text is a binding", () => {
      const node = { id: "t", component: "Text", text: { "@path": "/title" } };

      expect(change(node)).toBe(node);
    });

    it("drops body and other variants, and keeps the weight", () => {
      expect(
        change({
          id: "t",
          component: "Text",
          text: "Hi",
          variant: "body",
          weight: 2,
        }),
      ).toEqual({ id: "t", component: "Text", text: "Hi", weight: 2 });
      expect(
        change({ id: "t", component: "Text", text: "Hi", variant: "lead" }),
      ).toEqual({ id: "t", component: "Text", text: "Hi" });
    });
  });

  it("turns the action of a Button into its onClick", () => {
    const action = { event: { name: "book" } };

    expect(
      change({ id: "b", component: "Button", child: "label", action }),
    ).toEqual({
      id: "b",
      component: "Button",
      child: "label",
      onClick: action,
    });
  });

  it("keeps a Button with no action", () => {
    const node = { id: "b", component: "Button", child: "label" };

    expect(change(node)).toBe(node);
  });

  describe("TextField", () => {
    const value = { "@path": "/email" };

    it("turns validationRegexp into a regex check, after the checks it has", () => {
      const required = { condition: { "@call": "required", args: { value } } };

      expect(
        change({
          id: "f",
          component: "TextField",
          value,
          checks: [required],
          validationRegexp: "^.+@.+$",
        }),
      ).toEqual({
        id: "f",
        component: "TextField",
        value,
        checks: [
          required,
          {
            condition: {
              "@call": "regex",
              args: { value, pattern: "^.+@.+$" },
            },
          },
        ],
      });
    });

    it("adds the first check when the field has none", () => {
      expect(
        change({
          id: "f",
          component: "TextField",
          value,
          validationRegexp: "x",
        }),
      ).toEqual({
        id: "f",
        component: "TextField",
        value,
        checks: [
          { condition: { "@call": "regex", args: { value, pattern: "x" } } },
        ],
      });
    });

    it("drops validationRegexp without a value or with a non-string pattern", () => {
      expect(
        change({ id: "f", component: "TextField", validationRegexp: "x" }),
      ).toEqual({ id: "f", component: "TextField" });
      expect(
        change({ id: "f", component: "TextField", value, validationRegexp: 3 }),
      ).toEqual({ id: "f", component: "TextField", value });
    });
  });

  it("keeps every other component", () => {
    const node = { id: "c", component: "Column", variant: "caption" };

    expect(change(node)).toBe(node);
  });
});
