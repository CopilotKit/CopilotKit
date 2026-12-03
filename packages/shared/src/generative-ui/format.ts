import type {
  A2UIOperation,
  GenerativeUIJSONSchema,
  GenerativeUIManifest,
} from "./types";

/**
 * How the model sends generative UI.
 *
 * - `"tool"`: the model calls a tool. The tool args carry the UI.
 * - `"markdown"`: the model writes a fenced code block in its message.
 *
 * @experimental
 */
export type GenerativeUIFormatTransport = "tool" | "markdown";

/**
 * What a translator knows when it starts.
 *
 * @experimental
 */
export interface GenerativeUIFormatContext {
  /** The transport that delivers the text to translate. */
  transport: GenerativeUIFormatTransport;
  /** The components, functions, targets and surfaces of the run. */
  manifest: GenerativeUIManifest;
  /** Markdown: the id for a fence that names no surface. */
  fallbackSurfaceId?: string;
}

/**
 * One result of a translator: an A2UI 1.0 operation for the engine, or the
 * reason why an item of the format was not translated. The model reads the
 * reason in the surface summary.
 *
 * @experimental
 */
export type GenerativeUIFormatOutput =
  | { operation: A2UIOperation }
  | { rejected: string };

/**
 * Translates the streamed text of one tool call, or of one markdown fence,
 * into A2UI 1.0 operations. One translator reads one stream. Make a new one
 * for each tool call or fence.
 *
 * @experimental
 * @example
 * ```ts
 * const translator = format.createTranslator({ transport: "tool", manifest });
 * for (const delta of argDeltas) {
 *   const { target, outputs } = translator.push(delta);
 *   apply(target, outputs);
 * }
 * const { outputs, truncated } = translator.end();
 * ```
 */
export interface GenerativeUIFormatTranslator {
  /**
   * Adds the next part of the text. Returns the outputs completed by this
   * part, and the target once the text has named it.
   */
  push(delta: string): { target?: string; outputs: GenerativeUIFormatOutput[] };
  /**
   * The text has ended. Returns the last outputs.
   * `truncated`: the text ended inside an item.
   */
  end(): { outputs: GenerativeUIFormatOutput[]; truncated: boolean };
}

/**
 * A format that the model can write generative UI in. The format makes the
 * guide that the model reads, and translates what the model writes into
 * A2UI 1.0 operations. The same catalog and the same renderers show every
 * format.
 *
 * Give `tool` to support the tool transport, `fence` to support the
 * markdown transport, or both.
 *
 * @experimental
 * @example
 * ```ts
 * const myFormat: GenerativeUIFormat = {
 *   id: "my-format",
 *   fence: "my-ui",
 *   prompt: (manifest, transport) => buildMyGuide(manifest, transport),
 *   createTranslator: (context) => new MyTranslator(context),
 * };
 * ```
 */
export interface GenerativeUIFormat {
  /** The name of the format, for example `"a2ui-1.0"` or `"json-render"`. */
  id: string;
  /** Tool transport: the tool that the model calls. Left out: no tool transport. */
  tool?: {
    name: string;
    description: string;
    /** The JSON Schema of the tool args for this manifest. */
    parameters(manifest: GenerativeUIManifest): GenerativeUIJSONSchema;
  };
  /** Markdown transport: the language of the fence. Left out: no markdown transport. */
  fence?: string;
  /** The guide that the model reads, for one transport. */
  prompt(
    manifest: GenerativeUIManifest,
    transport: GenerativeUIFormatTransport,
  ): string;
  /** Makes a translator for one tool call or one fence. */
  createTranslator(
    context: GenerativeUIFormatContext,
  ): GenerativeUIFormatTranslator;
}
