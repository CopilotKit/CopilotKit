import { render, waitFor } from "@testing-library/svelte";
import { describe, expect, it } from "vitest";
import StreamMarkdown from "../../components/chat/StreamMarkdown.svelte";

describe("StreamMarkdown", () => {
  it("renders a fenced code block with a language label, copy and download actions", async () => {
    const view = render(StreamMarkdown, {
      props: { content: "```ts\nconst answer = 42;\n```" },
    });

    const block = await waitFor(() =>
      view.getByTestId("copilot-code-block-language"),
    );
    expect(block.textContent).toBe("typescript");

    const codeBlock = view.container.querySelector(
      '[data-streamdown="code-block"]',
    );
    expect(codeBlock).not.toBeNull();
    expect(
      codeBlock?.querySelector('[data-streamdown="code-block-header"]'),
    ).not.toBeNull();
    expect(
      codeBlock?.querySelector('[data-streamdown="code-block-body"]')
        ?.textContent,
    ).toBe("const answer = 42;");

    expect(view.getByTestId("copilot-code-block-copy")).toBeTruthy();
    expect(view.getByTestId("copilot-code-block-download")).toBeTruthy();

    // Syntax highlighting is applied through highlight.js token spans.
    expect(
      codeBlock?.querySelector(".hljs-keyword, .hljs-string, .hljs-number"),
    ).not.toBeNull();
  });

  it("renders inline code without leaking markdown backticks into the text", async () => {
    const view = render(StreamMarkdown, {
      props: { content: "Use `npm install` to install." },
    });

    const inline = await waitFor(() => {
      const element = view.container.querySelector(
        '[data-streamdown="inline-code"]',
      );
      expect(element).not.toBeNull();
      return element as HTMLElement;
    });

    expect(inline.textContent).toBe("npm install");
    expect(inline.textContent).not.toContain("`");
  });

  it("marks up tables so the shared table styles apply", async () => {
    const view = render(StreamMarkdown, {
      props: {
        content: "| Name | Value |\n| --- | --- |\n| foo | 1 |",
      },
    });

    await waitFor(() => {
      expect(
        view.container.querySelector('[data-streamdown="table"]'),
      ).not.toBeNull();
    });

    expect(
      view.container.querySelector('[data-streamdown="table-header"]'),
    ).not.toBeNull();
    expect(
      view.container.querySelector('[data-streamdown="table-header-cell"]'),
    ).not.toBeNull();
    expect(
      view.container.querySelector('[data-streamdown="table-cell"]'),
    ).not.toBeNull();
  });
});
