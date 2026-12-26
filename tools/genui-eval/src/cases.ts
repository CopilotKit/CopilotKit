import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { Preset } from "./config";

const evalCase = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  /** The user's request. */
  message: z.string().min(1),
  /**
   * "standard" for a case written for the standard catalog (its expected
   * components are standard ones). Left out in a cases file for another
   * catalog, passed with `--catalog`.
   */
  catalog: z.literal("standard").optional(),
  /** Capabilities and known risks, e.g. "chart", "form", "null-trap". */
  tags: z.array(z.string().min(1)).min(1),
  expect: z.object({
    /** True when a good answer shows UI, false when prose alone is right. */
    ui: z.boolean(),
    /**
     * Components a good answer uses. An entry can require a prop
     * ("EntityCard.image") or allow alternatives ("Image|EntityCard.image").
     */
    components: z.array(z.string()).optional(),
    /**
     * Checks on the props of the rendered components. Each passes when some
     * component of that name has a value at `path` (a dot path) that
     * `equals` one, is `oneOf` some (`null` for "not set"), or `exists`.
     */
    props: z
      .array(
        z
          .object({
            component: z.string().min(1),
            path: z.string().min(1),
            equals: z.unknown().optional(),
            oneOf: z.array(z.unknown()).min(1).optional(),
            exists: z.boolean().optional(),
          })
          .refine(
            (check) =>
              [
                "equals" in check,
                check.oneOf !== undefined,
                check.exists !== undefined,
              ].filter(Boolean).length <= 1,
            "give at most one of equals, oneOf, exists",
          ),
      )
      .optional(),
    /**
     * Every figure the reply draws (KPI values, targets, the numbers in
     * chart and table rows) must be a number of the case's context data: a
     * figure the model added up or worked out itself is invented.
     */
    figuresFromData: z.boolean().optional(),
  }),
  /**
   * What the app or its tools hand the agent, sent as agent context entries
   * the way CopilotKit sends them: places from a search, a forecast, the
   * product's plans. Facts the model cannot know from the request alone
   * belong here, so a good answer can use them instead of inventing them.
   * An object value is sent as JSON.
   */
  context: z
    .array(z.object({ description: z.string().min(1), value: z.unknown() }))
    .optional(),
  /** Earlier turns, oldest first (the format allows multi-turn cases). */
  history: z
    .array(
      z.object({ role: z.enum(["user", "assistant"]), content: z.string() }),
    )
    .optional(),
});

export type EvalCase = z.infer<typeof evalCase>;

/** The context entries of a case, with every value as text. */
export function caseContext(c: EvalCase) {
  return (c.context ?? []).map((entry) => ({
    description: entry.description,
    value:
      typeof entry.value === "string"
        ? entry.value
        : JSON.stringify(entry.value),
  }));
}
export type Split = "train" | "heldout";

const CASES_DIR = fileURLToPath(new URL("../cases/", import.meta.url));

/** Parses a JSONL case file. Throws with the line of the first problem. */
export function parseCases(text: string, file = "cases"): EvalCase[] {
  return text
    .split("\n")
    .map((line, index) => ({ line: line.trim(), index }))
    .filter(({ line }) => line !== "" && !line.startsWith("//"))
    .map(({ line, index }) => {
      let json: unknown;
      try {
        json = JSON.parse(line);
      } catch (error) {
        throw new Error(`${file}:${index + 1}: ${(error as Error).message}`, {
          cause: error,
        });
      }
      const parsed = evalCase.safeParse(json);
      if (!parsed.success) {
        throw new Error(
          `${file}:${index + 1}: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
        );
      }
      return parsed.data;
    });
}

/**
 * The cases of one split. The held-out split is the honest exam: it is
 * never used to change the prompt, and agents never read its file.
 */
export function loadCases(split: Split, dir = CASES_DIR): EvalCase[] {
  const file = `${dir}${split === "train" ? "train" : "heldout"}.jsonl`;
  return parseCases(readFileSync(file, "utf8"), file);
}

let bundled: Map<string, string> | undefined;

/**
 * Whether a case is one of the tool's own cases, unchanged: a case of a
 * cases file can reuse an id such as "loan-calculator" for another request,
 * and only the tool's own case has the reference answer of that id.
 */
export function isBundledCase(c: EvalCase) {
  bundled ??= new Map(
    [...loadCases("train"), ...loadCases("heldout")].map((own) => [
      own.id,
      JSON.stringify(own),
    ]),
  );
  return bundled.get(c.id) === JSON.stringify(c);
}

/** The cases of a JSONL file outside the tool, e.g. the queries for another catalog. */
export function loadCasesFile(file: string): EvalCase[] {
  const path = resolve(file);
  return parseCases(readFileSync(path, "utf8"), file);
}

/**
 * Throws when a case was written for the standard catalog and the run
 * uses another one: its expected components would not exist.
 */
export function checkCasesFit(
  cases: readonly EvalCase[],
  catalog: { id: string; standard: boolean },
) {
  if (catalog.standard) return;
  const misfit = cases.filter((c) => c.catalog === "standard");
  if (misfit.length > 0) {
    throw new Error(
      `${misfit.length} case(s) are for the standard catalog, not "${catalog.id}" (${misfit
        .slice(0, 3)
        .map((c) => c.id)
        .join(
          ", ",
        )}${misfit.length > 3 ? ", …" : ""}). Pass the cases of this catalog with --cases-file.`,
    );
  }
}

/** The cases a preset selects: all, or those with a tag. */
export function selectCases(
  cases: readonly EvalCase[],
  selector: Preset["cases"],
): EvalCase[] {
  if (selector === "all") return [...cases];
  const tag = selector.slice("tag:".length);
  return cases.filter((c) => c.tags.includes(tag));
}
