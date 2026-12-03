import type { GenerativeUIFormatOutput } from "../format";

/**
 * A markdown translator that reads one item on each complete line of a
 * fence body. Empty lines are skipped. `push` keeps an unfinished last line
 * until the next delta. `end()` reads the last line that has no newline, so
 * a broken last item becomes a rejection and `truncated` is always false.
 *
 * @param readLine - The outputs of one trimmed, non-empty line.
 *
 * @example
 * ```ts
 * const translator = createLineTranslator((line) => [{ rejected: line }]);
 * translator.push('{"a":1}\n{"b"'); // reads the first line only
 * translator.end(); // reads '{"b"'
 * ```
 */
export function createLineTranslator(
  readLine: (line: string) => GenerativeUIFormatOutput[],
) {
  let pending = "";
  const readLines = (lines: string[]) =>
    lines
      .map((line) => line.trim())
      .filter((line) => line !== "")
      .flatMap(readLine);
  return {
    push(delta: string) {
      const lines = (pending + delta).split("\n");
      pending = lines.pop() ?? "";
      return { outputs: readLines(lines) };
    },
    end() {
      const last = pending;
      pending = "";
      return { outputs: readLines([last]), truncated: false };
    },
  };
}
