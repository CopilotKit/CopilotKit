import type { EvalCase } from "./cases";
import { failedPropChecks, inventedFigures } from "./expect";
import type { SampleOutput } from "./harness";
import type { SurfaceCheck } from "./render-check";

/** The result of one tier for one sample. */
export interface TierResult {
  pass: boolean;
  /** Why it failed, one short reason per problem. Empty when it passed. */
  reasons: string[];
}

export interface CodeScores {
  /**
   * The reply parses as written, follows A2UI 1.0 and references only
   * components it sent. Fails on a run error, a parse error, a fence line
   * the client had to repair, or a missing component.
   */
  validOutput: TierResult;
  /**
   * Every surface rendered in jsdom with a root and no crash. Fails on a
   * render crash or a surface with no root.
   */
  render: TierResult;
  /**
   * It parses, follows A2UI 1.0 and renders: the reasons of `validOutput`
   * and `render`, per surface, then a repaired fence line.
   */
  validity: TierResult;
  /** Validity after the client or experimental repair has recovered the reply. */
  recoveredValidity: TierResult;
  /**
   * It uses the catalog correctly: no rejected operation, no invalid props,
   * the expected components and props, and (when the case asks) no figure
   * that is not in the data.
   */
  fidelity: TierResult;
  /** The code part of judgement: UI when the case wants UI, no prose-only surface. */
  judgement: TierResult;
}

/**
 * Whether the reply meets one expected entry. An entry is a component name
 * ("Image"), a component with a prop that is set ("EntityCard.image"), or
 * alternatives of those separated by "|": "Image|EntityCard.image" is a
 * photo either way.
 */
function meetsExpected(
  entry: string,
  used: ReadonlySet<string>,
  instances: NonNullable<SurfaceCheck["renderedComponents"]>,
) {
  return entry.split("|").some((alternative) => {
    const [name, prop] = alternative.split(".");
    if (!used.has(name)) return false;
    if (!prop) return true;
    return instances.some(
      (instance) =>
        instance.component === name &&
        instance.props[prop] !== undefined &&
        instance.props[prop] !== null &&
        instance.props[prop] !== "",
    );
  });
}

/** Why one surface did not render, and the ids it references but never sent. */
function surfaceProblems(check: SurfaceCheck) {
  const render = check.crash
    ? [`render crash: ${check.crash}`]
    : check.rendered
      ? []
      : ["surface did not render (no root)"];
  const missing = (check.missing ?? []).map(
    (id) => `missing component: "${id}" is referenced but never sent`,
  );
  return { render, missing };
}

const tier = (reasons: string[]): TierResult => ({
  pass: reasons.length === 0,
  reasons,
});

/**
 * Scores what code can decide. Reasons are short and stable ("invalid
 * props: value: Expected number, received string"), so reports can group
 * them.
 */
export function scoreCode(
  c: EvalCase,
  out: SampleOutput,
  checks: SurfaceCheck[],
): CodeScores {
  const parsing = [
    ...(out.error ? [`run error: ${out.error}`] : []),
    ...out.parseErrors.map((e) => e.replace(/: .*/, "")),
  ];
  const surfaces = checks.map(surfaceProblems);
  const validOutput = [
    ...parsing,
    ...surfaces.flatMap((surface) => surface.missing),
  ];
  const render = surfaces.flatMap((surface) => surface.render);
  // Per surface, its render problem comes before its missing components.
  const validity = [
    ...parsing,
    ...surfaces.flatMap((surface) => [...surface.render, ...surface.missing]),
  ];

  const fidelity: string[] = [];
  for (const rejected of out.rejected) {
    fidelity.push(`rejected by runtime: ${rejected.reason}`);
  }
  for (const check of checks) {
    for (const rejected of check.rejected)
      fidelity.push(`rejected by client: ${rejected}`);
    for (const error of check.errors) fidelity.push(error.message);
  }
  const used = new Set(checks.flatMap((check) => check.components));
  // With no UI at all, judgement already fails; fidelity grades the UI there is.
  const instances = checks
    .filter((check) => !check.deleted)
    .flatMap((check) => check.renderedComponents ?? []);
  if (c.expect.ui && out.surfaces.length > 0) {
    for (const entry of c.expect.components ?? []) {
      if (!meetsExpected(entry, used, instances))
        fidelity.push(`expected component not used: ${entry}`);
    }
    fidelity.push(...failedPropChecks(c.expect.props ?? [], instances));
  }
  // Whatever the case wants, a figure the reply drew must come from the data.
  if (c.expect.figuresFromData) {
    fidelity.push(
      ...inventedFigures(
        (c.context ?? []).map((entry) => entry.value),
        instances,
      ),
    );
  }

  const judgement: string[] = [];
  // A surface the reply deleted is not part of the UI the user ends up with.
  const hasUI =
    out.surfaces.length - checks.filter((check) => check.deleted).length > 0;
  if (c.expect.ui && !hasUI) judgement.push("no UI where UI helps");
  if (!c.expect.ui && hasUI) judgement.push("UI where prose alone is right");
  if (checks.some((check) => check.proseOnly))
    judgement.push("surface with prose only");

  // A line the client had to repair did not parse as the model wrote it.
  const repaired =
    (out.repairedLines?.length ?? 0) > 0 ? ["repaired fence line"] : [];
  return {
    validOutput: tier([...validOutput, ...repaired]),
    render: tier(render),
    validity: tier([...validity, ...repaired]),
    recoveredValidity: tier(validity),
    fidelity: tier(fidelity),
    judgement: tier(judgement),
  };
}
