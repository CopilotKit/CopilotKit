import type {
  GenerativeUIFormat,
  GenerativeUIFormatContext,
  GenerativeUIFormatOutput,
} from "../../format";
import { hasOwnKey } from "../../is-record";
import { RenderUIArgsStream } from "../../render-ui-args";
import { GENERATIVE_UI_RENDER_TOOL } from "../../types";
import type { GenerativeUIManifest } from "../../types";
import { createLineTranslator } from "../line-translator";
import { buildJsonRenderPrompt } from "./prompt";
import { createJsonRenderSurfaceTranslator } from "./translate";

/**
 * The id of the built-in json-render format.
 *
 * @experimental
 */
export const JSON_RENDER_FORMAT_ID = "json-render";

/** The language of a json-render code fence. */
const JSON_RENDER_FENCE = "json-render";

/** The key of the `render_ui` args that holds the patches. */
const PATCHES_KEY = "patches";

/** The key of the `render_ui` args that names the surface. */
const SURFACE_ID_KEY = "surfaceId";

const NOT_JSON_REASON = "patch is not valid JSON";
const NO_SURFACE_ID_REASON =
  'patch not applied: the render_ui args have no "surfaceId"';
const NO_FENCE_SURFACE_REASON =
  "patch not applied: the json-render fence has no surface id";

type SurfaceTranslator = ReturnType<typeof createJsonRenderSurfaceTranslator>;

/**
 * The json-render format. The model writes a spec of elements as JSON
 * patches (RFC 6902), and the translator turns each patch into A2UI 1.0
 * operations. The engine validates each operation against the catalog
 * after the translator.
 *
 * - Tool transport: the `render_ui` tool with the args
 *   `{ target, surfaceId, patches }`.
 * - Markdown transport: a `json-render` fence with one patch on each line.
 *   One fence is one surface. The fence surface id comes from
 *   `fallbackSurfaceId` in the translator context.
 *
 * @experimental
 * @example
 * ```ts
 * const format = jsonRender();
 * const guide = format.prompt(manifest, "tool");
 * const translator = format.createTranslator({ transport: "tool", manifest });
 * const { target, outputs } = translator.push(argsDelta);
 * ```
 */
export function jsonRender() {
  const format: GenerativeUIFormat = {
    id: JSON_RENDER_FORMAT_ID,
    fence: JSON_RENDER_FENCE,
    tool: {
      name: GENERATIVE_UI_RENDER_TOOL,
      description:
        "Render or update generative UI surfaces with json-render specs, sent as JSON patches. Follow the generative UI guide in context.",
      parameters: renderUIParameters,
    },
    prompt: buildJsonRenderPrompt,
    createTranslator,
  };
  return format;
}

/** The JSON Schema of the json-render `render_ui` args for one manifest. */
function renderUIParameters(manifest: GenerativeUIManifest) {
  return {
    type: "object",
    properties: {
      target: {
        type: "string",
        enum: manifest.targets.map((t) => t.id),
        description:
          'Where the surface is shown: "chat" or a named inline target.',
      },
      surfaceId: {
        type: "string",
        description:
          "The surface to build. A new id makes a new surface. The id of an existing surface changes it.",
      },
      patches: {
        type: "array",
        description:
          "JSON patches (RFC 6902) that build the json-render spec, applied in order.",
        items: { type: "object" },
      },
    },
    required: ["target", "surfaceId", "patches"],
  };
}

function createTranslator(context: GenerativeUIFormatContext) {
  return context.transport === "tool"
    ? createToolTranslator(context.manifest)
    : createMarkdownTranslator(context);
}

/** True when the surface was created in an earlier run and still shows. */
function surfaceExists(manifest: GenerativeUIManifest, surfaceId: string) {
  const surface = hasOwnKey(manifest.surfaces, surfaceId)
    ? manifest.surfaces[surfaceId]
    : undefined;
  return surface !== undefined && surface.status === undefined;
}

/**
 * Tool transport: reads the `patches` array and the `surfaceId` field of
 * the streamed `render_ui` args. Patches that arrive before `surfaceId` are
 * held until it arrives. When the args end with no `surfaceId`, the held
 * patches are rejected.
 */
function createToolTranslator(manifest: GenerativeUIManifest) {
  const stream = new RenderUIArgsStream({ arrayKey: PATCHES_KEY });
  let surface: SurfaceTranslator | undefined;
  let held: Array<Record<string, unknown> | null> = [];

  function translate(
    translator: SurfaceTranslator,
    items: Array<Record<string, unknown> | null>,
  ) {
    return items.flatMap((item) =>
      item === null ? [{ rejected: NOT_JSON_REASON }] : translator.apply(item),
    );
  }

  return {
    push(delta: string) {
      const { target, newOperations } = stream.push(delta);
      held.push(...newOperations);
      const surfaceId = stream.stringField(SURFACE_ID_KEY);
      if (surfaceId === undefined) return { target, outputs: [] };
      surface ??= createJsonRenderSurfaceTranslator({
        surfaceId,
        manifest,
        exists: surfaceExists(manifest, surfaceId),
      });
      const items = held;
      held = [];
      return { target, outputs: translate(surface, items) };
    },
    end() {
      const outputs: GenerativeUIFormatOutput[] = held.map((item) => ({
        rejected: item === null ? NOT_JSON_REASON : NO_SURFACE_ID_REASON,
      }));
      held = [];
      return { outputs, truncated: stream.hasIncompleteOperation };
    },
  };
}

/**
 * Markdown transport: one JSON patch on each complete line of the fence
 * body. Empty lines are skipped. `end()` reads a last line that has no
 * newline, so a broken last patch is rejected with a reason and
 * `truncated` is always false.
 */
function createMarkdownTranslator(context: GenerativeUIFormatContext) {
  const { fallbackSurfaceId, manifest } = context;
  const surface =
    fallbackSurfaceId === undefined
      ? undefined
      : createJsonRenderSurfaceTranslator({
          surfaceId: fallbackSurfaceId,
          manifest,
          exists: false,
        });

  function lineOutputs(line: string) {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return [{ rejected: NOT_JSON_REASON }];
    }
    return surface
      ? surface.apply(value)
      : [{ rejected: NO_FENCE_SURFACE_REASON }];
  }

  return createLineTranslator(lineOutputs);
}
