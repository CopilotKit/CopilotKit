import type { A2uiAdapter } from "@standard_ui/a2ui";
import type { StandardUIV1 } from "@standard_ui/ag-ui";
import { signatures } from "./catalog";
import type { Catalog } from "./catalog";
import { Program } from "./program";

const grammar = [
  "## Grammar Rules",
  "Write one A2UI Express program without tags. Assign root to a component. Put each assignment on its own line.",
  "Use positional arguments in signature order or key=value. Skip optional arguments with _. Nest components inline or refer to a component by its assigned name.",
  'Use double-quoted strings, numbers, true, false, null, lists and maps. Initialize data with $/name = "Ada" and bind with $/name.',
  "Use _template($/items, item) for a repeated child and $label for an item field.",
  'For actions use Event("submit", {name: $/name}, userMessage="Save") or a catalog function. Use functions directly in values.',
  'Use checks=[?required, ?email("Enter an email")] to validate a bound value.',
].join("\n");

/** Compile only the model's syntax. The existing A2UI adapter owns validation
 * and conversion, including the component tree and action bindings. */
export function expressAdapter(
  catalog: Catalog,
  adapter: A2uiAdapter,
): StandardUIV1 {
  const json = adapter["~standard-ui"];
  const definitions = signatures(catalog);
  function parser(): StandardUIV1.Parser<unknown> {
    const program = new Program(definitions);
    const issues: StandardUIV1.Issue[] = [];
    function fail(error: unknown) {
      issues.push({
        code: "PARSE_ERROR",
        message:
          error instanceof Error ? error.message : "Invalid Express program",
      });
      return { issues };
    }
    return {
      push(chunk) {
        try {
          if (!issues.length && program.feed(chunk)) {
            return {
              partial: true,
              document: program.document(catalog.catalogId),
            };
          }
        } catch (error) {
          fail(error);
        }
        return { partial: true };
      },
      end() {
        if (issues.length) return { issues };
        try {
          program.finish();
          const validator = json.parser();
          validator.push(JSON.stringify(program.document(catalog.catalogId)));
          return validator.end();
        } catch (error) {
          return fail(error);
        }
      },
    };
  }
  return {
    "~standard-ui": {
      version: 1,
      vendor: "a2ui",
      language: "text/vnd.a2ui-express",
      catalog: json.catalog,
      instructions: () =>
        [
          grammar,
          ...[
            ...definitions.components.values(),
            ...definitions.functions.values(),
          ].map((def) => def.text),
        ].join("\n\n"),
      parser,
      validate(value) {
        const stream = parser();
        if (typeof value === "string") stream.push(value);
        return stream.end();
      },
      toCore: json.toCore.bind(json),
    },
  };
}
