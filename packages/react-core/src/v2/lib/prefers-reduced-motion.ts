/**
 * Whether the reader asked for reduced motion. Read when a motion is about to
 * start, so a change to the setting applies to the next one.
 */
export function prefersReducedMotion(): boolean {
  return (
    typeof matchMedia === "function" &&
    matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}
