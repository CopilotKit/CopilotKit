import {
  buildGenerativeUIMarkdownGuidelines,
  generativeUIGuideFeatures,
} from "../../a2ui-prompts";
import type { GenerativeUIFormat, GenerativeUIFormatContext } from "../format";
import { isRecord } from "../is-record";
import { createLineTranslator } from "./line-translator";
import { buildGenerativeUIPrompt } from "../prompt";
import { RenderUIArgsStream } from "../render-ui-args";
import { GENERATIVE_UI_RENDER_TOOL } from "../types";
import type { A2UIOperation, GenerativeUIManifest } from "../types";

/**
 * The id of the built-in A2UI 1.0 format.
 *
 * @experimental
 */
export const A2UI_FORMAT_ID = "a2ui-1.0";

/**
 * The fence language of A2UI markdown. It is the same value as
 * `A2UI_FENCE_LANGUAGE` in `@copilotkit/core`. Shared must not import core,
 * so the value is written here again.
 */
const A2UI_FENCE = "a2ui";

/** The reason for an item that is not valid JSON. The runtime uses the same text. */
const NOT_JSON_REASON = "operation is not valid JSON";
/** The reason for JSON that is not an object. `validateOperation` uses the same text. */
const NOT_OBJECT_REASON = "operation must be a JSON object";

/**
 * The built-in A2UI 1.0 format. The model writes A2UI 1.0 operations, so
 * the translator gives each operation back without a change. The engine
 * validates each operation against the catalog after the translator.
 *
 * - Tool transport: the `render_ui` tool with the args
 *   `{ target, operations }`.
 * - Markdown transport: an `a2ui` fence with one JSON operation on each line.
 *
 * @experimental
 * @example
 * ```ts
 * const format = a2ui();
 * const guide = format.prompt(manifest, "tool");
 * const translator = format.createTranslator({ transport: "tool", manifest });
 * const { target, outputs } = translator.push(argsDelta);
 * ```
 */
export function a2ui() {
  const format: GenerativeUIFormat = {
    id: A2UI_FORMAT_ID,
    fence: A2UI_FENCE,
    tool: {
      name: GENERATIVE_UI_RENDER_TOOL,
      description:
        "Render or update generative UI surfaces, or call app functions, with A2UI v1.0 operations. Follow the generative UI guide in context.",
      parameters: renderUIParameters,
    },
    prompt: (manifest, transport) =>
      transport === "tool"
        ? buildGenerativeUIPrompt(manifest)
        : buildGenerativeUIMarkdownGuidelines(
            generativeUIGuideFeatures(manifest),
          ),
    createTranslator,
  };
  return format;
}

/** The JSON Schema of the `render_ui` args for one manifest. */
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
      operations: {
        type: "array",
        description: "A2UI v1.0 operations, applied in order.",
        items: { type: "object" },
      },
    },
    required: ["target", "operations"],
  };
}

function createTranslator(context: GenerativeUIFormatContext) {
  return context.transport === "tool"
    ? createToolTranslator()
    : createMarkdownTranslator();
}

/**
 * An object goes on as an operation. The engine checks its shape with
 * `validateOperation` before it applies it, so this translator does not.
 */
function toOperation(value: Record<string, unknown>) {
  return { operation: value as A2UIOperation };
}

/** A `render_ui` array element. `null`: the element is not a JSON object. */
function toolElementOutput(value: Record<string, unknown> | null) {
  return value === null ? { rejected: NOT_JSON_REASON } : toOperation(value);
}

/** One line of an `a2ui` fence body. */
function lineOutput(line: string) {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return { rejected: NOT_JSON_REASON };
  }
  return isRecord(value) ? toOperation(value) : { rejected: NOT_OBJECT_REASON };
}

/**
 * Tool transport: reads the `operations` array of the streamed `render_ui`
 * args with {@link RenderUIArgsStream}.
 */
function createToolTranslator() {
  const stream = new RenderUIArgsStream();
  return {
    push(delta: string) {
      const { target, newOperations } = stream.push(delta);
      return { target, outputs: newOperations.map(toolElementOutput) };
    },
    end() {
      return { outputs: [], truncated: stream.hasIncompleteOperation };
    },
  };
}

/**
 * Markdown transport: one JSON operation on each line of the fence body.
 * Empty lines are skipped. `end()` reads a last line that has no newline.
 * An item that does not parse is rejected with a reason, so `truncated` is
 * always false.
 *
 * `@copilotkit/core` reads `a2ui` fences with its own fence pipeline. This
 * translator is for other callers that get an `a2ui` fence body.
 */
function createMarkdownTranslator() {
  return createLineTranslator((line) => [lineOutput(line)]);
}
