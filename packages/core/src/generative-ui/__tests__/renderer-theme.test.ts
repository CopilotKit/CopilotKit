// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import {
  ɵisInDarkMode,
  ɵrendererTheme,
  ɵwatchDarkMode,
} from "../renderer-theme";

const theme = {
  "--a2ui-color-accent": "red",
  "--a2ui-color-panel": "white",
  dark: { "--a2ui-color-panel": "black" },
};

describe("ɵrendererTheme", () => {
  it("gives the top-level values in light mode", () => {
    expect(ɵrendererTheme(theme, false)).toStrictEqual({
      "--a2ui-color-accent": "red",
      "--a2ui-color-panel": "white",
    });
  });

  it("puts the dark values over the top-level values in dark mode", () => {
    expect(ɵrendererTheme(theme, true)).toStrictEqual({
      "--a2ui-color-accent": "red",
      "--a2ui-color-panel": "black",
    });
  });

  it("gives the top-level values in dark mode when the theme has no dark values", () => {
    expect(
      ɵrendererTheme({ "--a2ui-color-accent": "red" }, true),
    ).toStrictEqual({ "--a2ui-color-accent": "red" });
  });

  it("gives undefined for no theme", () => {
    expect(ɵrendererTheme(undefined, true)).toBeUndefined();
  });
});

/** An element two levels under `<body>`, with its parent. */
function nestedElement() {
  const parent = document.createElement("section");
  const element = document.createElement("div");
  parent.append(element);
  document.body.append(parent);
  return { parent, element };
}

/** Lets the MutationObserver callbacks run. */
const flushMutations = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("ɵisInDarkMode", () => {
  afterEach(() => {
    document.body.replaceChildren();
    document.documentElement.className = "";
  });

  it("is false with no dark class", () => {
    expect(ɵisInDarkMode(nestedElement().element)).toBe(false);
  });

  it("is true when an ancestor has the dark class", () => {
    const { parent, element } = nestedElement();
    parent.classList.add("dark");

    expect(ɵisInDarkMode(element)).toBe(true);
  });

  it("is true when the element has the dark class", () => {
    const { element } = nestedElement();
    element.classList.add("dark");

    expect(ɵisInDarkMode(element)).toBe(true);
  });
});

describe("ɵwatchDarkMode", () => {
  afterEach(() => {
    document.body.replaceChildren();
    document.documentElement.className = "";
  });

  it("calls back with each new mode when the dark class moves", async () => {
    const { parent, element } = nestedElement();
    const modes: boolean[] = [];
    const stop = ɵwatchDarkMode(element, (isDark) => modes.push(isDark));

    document.documentElement.classList.add("dark");
    await flushMutations();
    document.documentElement.classList.remove("dark");
    parent.classList.add("dark");
    await flushMutations();
    parent.classList.remove("dark");
    await flushMutations();
    stop();

    expect(modes).toEqual([true, false]);
  });

  it("does not call back for a class change that keeps the mode", async () => {
    const { parent, element } = nestedElement();
    const modes: boolean[] = [];
    const stop = ɵwatchDarkMode(element, (isDark) => modes.push(isDark));

    parent.classList.add("highlighted");
    await flushMutations();
    stop();

    expect(modes).toEqual([]);
  });

  it("does not call back for the mode at the start", async () => {
    const { parent, element } = nestedElement();
    parent.classList.add("dark");
    const modes: boolean[] = [];
    const stop = ɵwatchDarkMode(element, (isDark) => modes.push(isDark));

    parent.classList.add("highlighted");
    await flushMutations();
    parent.classList.remove("dark");
    await flushMutations();
    stop();

    expect(modes).toEqual([false]);
  });

  it("stops calling back after stop", async () => {
    const { parent, element } = nestedElement();
    const modes: boolean[] = [];
    const stop = ɵwatchDarkMode(element, (isDark) => modes.push(isDark));

    stop();
    parent.classList.add("dark");
    await flushMutations();

    expect(modes).toEqual([]);
  });

  it("ignores attribute changes other than the class", async () => {
    const { parent, element } = nestedElement();
    parent.classList.add("dark");
    const modes: boolean[] = [];
    const stop = ɵwatchDarkMode(element, (isDark) => modes.push(isDark));
    // Moves the element out of the dark parent with no class change, then
    // changes another attribute: the observer does not look again.
    document.body.append(element);
    element.setAttribute("data-state", "open");
    await flushMutations();
    stop();

    expect(modes).toEqual([]);
  });
});
