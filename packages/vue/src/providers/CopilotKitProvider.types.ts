import type {
  ɵCopilotKitLearningOptions,
  ɵCopilotKitProviderBaseOptions,
} from "@copilotkit/core";
import type {
  SandboxFunction,
  VueActivityMessageRenderer,
  VueCustomMessageRenderer,
  VueFrontendTool,
  VueHumanInTheLoop,
  VueToolCallRenderer,
} from "../types";
import type { MarkdownRendererValue } from "./markdown-renderer";
import type { GenerativeUIRenderer } from "@copilotkit/core/generative-ui";
import type { GenerativeUI } from "../generative-ui/catalog";
import type { GenerativeUIConfig } from "../generative-ui/runtime-context";

/**
 * Host-side options for MCP Apps widgets, set on `<CopilotKitProvider
 * :mcp-apps="...">`. The same shape Angular's `provideMCPApps()` takes; every
 * field is optional and merged over the shared defaults.
 */
export type MCPAppsOptions = NonNullable<
  ɵCopilotKitProviderBaseOptions["mcpApps"]
>;

export interface CopilotKitProviderProps extends ɵCopilotKitProviderBaseOptions {
  /**
   * CSP nonce for the `<style>` tag CopilotKit adds. Set it when your
   * Content-Security-Policy limits `style-src` to a nonce.
   */
  nonce?: string;
  /**
   * Set to `false` when you import `@copilotkit/core/styles.css` yourself, so
   * browsers cache the CSS as a file. CopilotKit then adds no `<style>` tag.
   * @default true
   */
  injectStyles?: boolean;
  renderToolCalls?: VueToolCallRenderer<any>[];
  renderActivityMessages?: VueActivityMessageRenderer<unknown>[];
  renderCustomMessages?: VueCustomMessageRenderer[];
  frontendTools?: VueFrontendTool[];
  humanInTheLoop?: VueHumanInTheLoop[];
  /**
   * Expose your frontend tools to browser agents through WebMCP
   * (`document.modelContext`), not only to your own agent. Defaults to `false`.
   *
   * When `true`, every frontend tool that has a `handler` and a `description`
   * is registered with WebMCP, unless the tool sets `webmcp: false`.
   * Human-in-the-loop tools and render-only tools are not included. When
   * `false`, only tools that set `webmcp: true` or `webmcp: { annotations }`
   * are registered. Does nothing in browsers without WebMCP support. Turn it
   * on only when every handler checks its own authorization: any browser
   * agent on the page can call an exposed tool.
   *
   * ```vue
   * <CopilotKitProvider runtime-url="/api/copilotkit" defaultWebMCPTools />
   * ```
   */
  defaultWebMCPTools?: boolean;
  openGenerativeUI?: {
    sandboxFunctions?: SandboxFunction[];
    designSkill?: string;
  };
  /**
   * Disable the CopilotKit Inspector in development.
   * The Inspector is enabled by default in development browser builds and is
   * always disabled in production and during server rendering.
   */
  enableInspector?: boolean;
  /**
   * Experimental. Native generative UI. Pass `ui` from `createGenerativeUI`,
   * and the agent renders your Vue components in the chat or in a
   * `<GenerativeUISurface id>` on the page. The library binds the props that
   * match the declared state and the events that match the declared
   * functions. The model does not see them.
   *
   * Bind it in camelCase, as `:generativeUI`. Vue reads the kebab-case
   * `:generative-ui` as a different prop (`generativeUi`).
   *
   * To draw the surfaces with plain A2UI instead, pass a `renderer`, for
   * example `a2uiRenderer()` from `@copilotkit/a2ui/dom`, in place of `ui`.
   *
   * When you leave it out and the runtime turns generative UI on, the
   * provider uses `standardUI` for the agents of the runtime. It loads the
   * standard components only then.
   *
   * @example
   * ```vue
   * <CopilotKitProvider runtime-url="/api/copilotkit" :generativeUI="{ ui }">
   *   <CopilotChat />
   * </CopilotKitProvider>
   * ```
   */
  generativeUI?: GenerativeUIConfig;
  /**
   * @deprecated Use `generativeUI`. The provider passes `a2ui` on to
   * `generativeUI`: `:a2ui="{ catalog, theme }"` works as
   * `:generativeUI="{ ui: catalog, theme }"`, or as
   * `:generativeUI="{ renderer: catalog, theme }"` when `catalog` is a
   * renderer. When both props are set, `generativeUI` wins, and `a2ui`
   * gives only a `theme` that it leaves out. The other v0.9 options (`onAction`,
   * `loadingComponent`, `recovery`, `includeSchema`) have no 2.0 equivalent.
   * See https://docs.copilotkit.ai/generative-ui/components/from-a2ui
   */
  a2ui?: {
    /**
     * A UI from `createGenerativeUI`, which is the `ui` of `generativeUI`,
     * or a renderer, which is its `renderer`.
     */
    catalog?: GenerativeUI | GenerativeUIRenderer;
    /** Values for the `--a2ui-*` CSS variables. It is the `theme` of `generativeUI`. */
    theme?: GenerativeUIConfig["theme"];
  };
  /**
   * Global markdown renderer for assistant/reasoning messages. Either a Vue
   * component (escape hatch — receives `{ content: string; isStreaming?: boolean }`)
   * or a `DefaultMarkdownRendererProps` config object (e.g.
   * `{ nodeRenderers: { codeBlock: ShikiBlock } }`) to configure the built-in
   * streaming renderer without writing a wrapper. Overrides the built-in default;
   * a per-message slot still wins.
   */
  markdownRenderer?: MarkdownRendererValue;
}

/** The object form of the `learning` prop. */
export type CopilotKitLearningOptions = ɵCopilotKitLearningOptions;
