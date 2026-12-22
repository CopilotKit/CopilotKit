import type { GenerativeUITheme } from "@copilotkit/shared/generative-ui";

/**
 * The theme values that a renderer gets: the top-level values, with the
 * `dark` values over them in dark mode. A renderer applies flat values
 * only, so the host picks the mode, as the stylesheet of a Standard UI
 * surface does with its `.dark` rule.
 *
 * @param theme - The resolved `generativeUI.theme`, if any.
 * @param isDark - True in dark mode (see {@link ɵisInDarkMode}).
 *
 * @example
 * ```ts
 * ɵrendererTheme({ "--a2ui-color-panel": "#fff", dark: { "--a2ui-color-panel": "#000" } }, true);
 * // { "--a2ui-color-panel": "#000" }
 * ```
 */
export function ɵrendererTheme(
  theme: GenerativeUITheme | undefined,
  isDark: boolean,
) {
  if (!theme) return undefined;
  const { dark, ...base } = theme;
  return isDark && dark ? { ...base, ...dark } : base;
}

/**
 * True when `element` or one of its ancestors has the `dark` class.
 *
 * @param element - The element that the renderer draws in, or its host.
 */
export function ɵisInDarkMode(element: Element) {
  return element.closest(".dark") !== null;
}

/**
 * Calls `onChange` with the new mode each time `element` goes in or out of
 * dark mode. The `dark` class can move to any ancestor at any time, so
 * every class change in the document of `element` is checked.
 *
 * @param element - The element whose mode to follow.
 * @param onChange - Gets `true` when the element goes in dark mode, and
 *   `false` when it goes out. It is not called for the current mode: read
 *   that with {@link ɵisInDarkMode}.
 * @returns A function that stops watching.
 *
 * @example
 * ```ts
 * let isDark = ɵisInDarkMode(element);
 * const stop = ɵwatchDarkMode(element, (next) => (isDark = next));
 * ```
 */
export function ɵwatchDarkMode(
  element: Element,
  onChange: (isDark: boolean) => void,
) {
  let isDark = ɵisInDarkMode(element);
  const observer = new MutationObserver(() => {
    const next = ɵisInDarkMode(element);
    if (next === isDark) return;
    isDark = next;
    onChange(next);
  });
  observer.observe(element.ownerDocument.documentElement, {
    attributes: true,
    attributeFilter: ["class"],
    subtree: true,
  });
  return () => observer.disconnect();
}
