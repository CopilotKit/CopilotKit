// Type-only assertions for `useRenderTool`, never executed.
import { describe, expectTypeOf, it } from "vitest";
import { h } from "vue";
import type { FunctionalComponent } from "vue";
import { z } from "zod";
import { useRenderTool } from "../use-render-tool";
import type {
  RenderToolCompleteProps,
  RenderToolExecutingProps,
  RenderToolInProgressProps,
  RenderToolProps,
} from "../../index";

const parameters = z.object({ artifactId: z.string() });
type Params = { artifactId: string };

describe("useRenderTool types", () => {
  it("types the props of a render function from the parameters schema", () => {
    useRenderTool({
      name: "view_artifact",
      parameters,
      render: (props) => {
        expectTypeOf(props).toEqualTypeOf<RenderToolProps<typeof parameters>>();
        if (props.status === "complete") {
          expectTypeOf(props.parameters).toEqualTypeOf<Params>();
          expectTypeOf(props.result).toEqualTypeOf<string>();
        }
        return h("div", props.parameters.artifactId);
      },
    });
  });

  it("rejects a render function that reads a missing parameter", () => {
    useRenderTool({
      name: "view_artifact",
      parameters,
      // @ts-expect-error `missing` is not a parameter.
      render: (props) => h("div", props.parameters.missing),
    });
  });

  it("still accepts a functional component typed with the props", () => {
    const ViewArtifact: FunctionalComponent<
      RenderToolProps<typeof parameters>
    > = (props) => h("div", props.parameters.artifactId);
    useRenderTool({ name: "view_artifact", parameters, render: ViewArtifact });
    useRenderTool({ name: "*", render: ViewArtifact });
  });

  it("keeps the wildcard renderer untyped", () => {
    useRenderTool({
      name: "*",
      render: (props) => {
        expectTypeOf(props).toBeAny();
        return h("div", props.name);
      },
    });
  });

  it("exports the props types", () => {
    type S = typeof parameters;
    expectTypeOf<RenderToolInProgressProps<S>["parameters"]>().toEqualTypeOf<
      Partial<Params>
    >();
    expectTypeOf<
      RenderToolExecutingProps<S>["status"]
    >().toEqualTypeOf<"executing">();
    expectTypeOf<
      RenderToolCompleteProps<S>["result"]
    >().toEqualTypeOf<string>();
  });
});
