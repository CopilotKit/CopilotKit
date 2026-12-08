import { partialJSONParse } from "../../../utils";
import type {
  GenerativeUIFormat,
  GenerativeUIFormatContext,
  GenerativeUIFormatOutput,
} from "../../format";
import { hasOwnKey, isRecord } from "../../is-record";
import { RenderUIArgsStream } from "../../render-ui-args";
import { GENERATIVE_UI_RENDER_TOOL } from "../../types";
import type { GenerativeUIManifest } from "../../types";
import { createLineTranslator } from "../line-translator";
import { buildOpenUILangPrompt, FENCE_LANGUAGE } from "./prompt";
import { createOpenUILangSurfaceTranslator } from "./translate";

/**
 * The id of the built-in OpenUI Lang format.
 *
 * @experimental
 */
export const OPENUI_LANG_FORMAT_ID = "openui-lang";

/** The key of the `render_ui` args that holds the program. */
const PROGRAM_KEY = "program";

/** The key of the `render_ui` args that names the surface. */
const SURFACE_ID_KEY = "surfaceId";

const NO_SURFACE_ID_REASON =
  'statement not applied: the render_ui args have no "surfaceId"';
const NO_FENCE_SURFACE_REASON =
  "statement not applied: the openui fence has no surface id";

type SurfaceTranslator = ReturnType<typeof createOpenUILangSurfaceTranslator>;

/**
 * The OpenUI Lang format. The model writes a program with one statement on
 * each line, and the translator turns each statement into A2UI 1.0
 * operations. The engine validates each operation against the catalog
 * after the translator.
 *
 * - Tool transport: the `render_ui` tool with the args
 *   `{ target, surfaceId, program }`. `program` is the program text in one
 *   JSON string. Each line is translated as soon as it is complete.
 * - Markdown transport: an `openui` fence with one statement on each line.
 *   One fence is one surface. The fence surface id comes from
 *   `fallbackSurfaceId` in the translator context.
 *
 * @experimental
 * @example
 * ```ts
 * const format = openuiLang();
 * const guide = format.prompt(manifest, "tool");
 * const translator = format.createTranslator({ transport: "tool", manifest });
 * const { target, outputs } = translator.push(argsDelta);
 * ```
 */
export function openuiLang() {
  const format: GenerativeUIFormat = {
    id: OPENUI_LANG_FORMAT_ID,
    fence: FENCE_LANGUAGE,
    tool: {
      name: GENERATIVE_UI_RENDER_TOOL,
      description:
        "Render or update generative UI surfaces with an OpenUI Lang program. Follow the generative UI guide in context.",
      parameters: renderUIParameters,
    },
    prompt: buildOpenUILangPrompt,
    createTranslator,
  };
  return format;
}

/** The JSON Schema of the OpenUI Lang `render_ui` args for one manifest. */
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
      program: {
        type: "string",
        description: "OpenUI Lang statements, one per line.",
      },
    },
    required: ["target", "surfaceId", "program"],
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

/** The trimmed lines of `text` that are not empty. */
function statementLines(text: string) {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

/**
 * Tool transport: reads the `program` string and the `surfaceId` field of
 * the streamed `render_ui` args.
 *
 * While `program` streams, a partial parse of the args gives the program
 * so far. Only the complete lines (the lines that end with a newline) are
 * read, and each line is read one time. Lines that arrive before
 * `surfaceId` are held until it arrives. When the args end with no
 * `surfaceId`, the held lines are rejected.
 *
 * `end()` reads the last line of the program when it has no newline.
 * `truncated` is true when the args ended inside the `program` string. Then
 * the unfinished last line is not read.
 */
function createToolTranslator(manifest: GenerativeUIManifest) {
  // The stream reads the complete top-level strings (`target`, `surfaceId`
  // and `program`) and keeps the args text. The format has no array.
  const stream = new RenderUIArgsStream();
  let surface: SurfaceTranslator | undefined;
  /** The start of the program that was already read, up to a newline. */
  let read = "";
  let held: string[] = [];

  /**
   * The program so far: the complete string once it is closed, or else the
   * partial string. `undefined` until the program string has started.
   */
  function programSoFar() {
    const complete = stream.stringField(PROGRAM_KEY);
    if (complete !== undefined) return complete;
    const args: unknown = partialJSONParse(stream.text);
    const partial = isRecord(args) ? args[PROGRAM_KEY] : undefined;
    return typeof partial === "string" ? partial : undefined;
  }

  /**
   * The complete lines of `program` that were not read before. A partial
   * parse can change the end of the program (for example a cut escape), so
   * the text already read must still be the start of the program. If it is
   * not, the lines wait for the next delta.
   */
  function takeCompleteLines(program: string) {
    const end = program.lastIndexOf("\n") + 1;
    const hasNewLines = end > read.length && program.startsWith(read);
    if (!hasNewLines) return [];
    const lines = statementLines(program.slice(read.length, end));
    read = program.slice(0, end);
    return lines;
  }

  function translate(lines: string[]) {
    if (surface === undefined) {
      const rejected: GenerativeUIFormatOutput[] = lines.map(() => ({
        rejected: NO_SURFACE_ID_REASON,
      }));
      return rejected;
    }
    const translator = surface;
    return lines.flatMap((line) => translator.apply(line));
  }

  return {
    push(delta: string) {
      const { target } = stream.push(delta);
      const program = programSoFar();
      if (program !== undefined) held.push(...takeCompleteLines(program));
      const surfaceId = stream.stringField(SURFACE_ID_KEY);
      if (surfaceId === undefined) return { target, outputs: [] };
      surface ??= createOpenUILangSurfaceTranslator({
        surfaceId,
        manifest,
        exists: surfaceExists(manifest, surfaceId),
      });
      const lines = held;
      held = [];
      return { target, outputs: translate(lines) };
    },
    end() {
      const complete = stream.stringField(PROGRAM_KEY);
      const truncated = complete === undefined && programSoFar() !== undefined;
      const lines = held;
      held = [];
      const hasLastLine = complete !== undefined && complete.startsWith(read);
      if (hasLastLine) {
        lines.push(...statementLines(complete.slice(read.length)));
      }
      return { outputs: translate(lines), truncated };
    },
  };
}

/**
 * Markdown transport: one statement on each complete line of the fence
 * body. Empty lines are skipped. `end()` reads a last line that has no
 * newline, so `truncated` is always false.
 */
function createMarkdownTranslator(context: GenerativeUIFormatContext) {
  const { fallbackSurfaceId, manifest } = context;
  const surface =
    fallbackSurfaceId === undefined
      ? undefined
      : createOpenUILangSurfaceTranslator({
          surfaceId: fallbackSurfaceId,
          manifest,
          exists: false,
        });

  function lineOutputs(line: string) {
    const outputs: GenerativeUIFormatOutput[] = surface
      ? surface.apply(line)
      : [{ rejected: NO_FENCE_SURFACE_REASON }];
    return outputs;
  }

  return createLineTranslator(lineOutputs);
}
