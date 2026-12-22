import { BuiltInAgent } from "@copilotkit/runtime/agent";
import { CopilotKitRuntime } from "@copilotkit/runtime";
import type { BuiltInAgentClassicConfig as AgentConfig } from "@copilotkit/runtime/agent";
// TODO(copilotkit-2.0): `CopilotKitRequestHandler` was removed in 2.0. Use `CopilotKitRuntimeFetchHandler`. It takes the `Request` directly, not `{ request }`.
import type { CopilotKitRequestHandler } from "@copilotkit/runtime";
import { createCopilotKitNodeHandler } from "@copilotkit/runtime/node";
// TODO(copilotkit-2.0): `ImageData` was removed in 2.0. Use `ImageInputPart`, and send images as `content` parts. See https://docs.copilotkit.ai/migrate/removed-apis-2.0
import type { ImageData } from "@copilotkit/shared";

const config: AgentConfig = { model: "openai/gpt-5" };
export const agent = new BuiltInAgent(config);
export const runtime = new CopilotKitRuntime({ agents: { default: agent } });
export const listener = createCopilotKitNodeHandler(async () => new Response());
// TODO(copilotkit-2.0): `useA2UIStore` was removed with `@copilotkit/a2ui-renderer` in 2.0. A renderer from `createCatalog` gets resolved props with `set<Prop>` setters, and sends actions with `dispatch`. Pass `onError` to `a2uiRenderer` from "@copilotkit/a2ui/dom" to see errors. See https://docs.copilotkit.ai/migrate/generative-ui-2.0#keep-rendering-a2ui
export const store = useA2UIStore;
// TODO(copilotkit-2.0): `createA2UICatalog` was removed with `@copilotkit/a2ui-renderer` in 2.0. Use `createCatalog(definitions, renderers, { catalogId, includeBasicCatalog })` from "@copilotkit/a2ui/react-catalog". See https://docs.copilotkit.ai/migrate/generative-ui-2.0#keep-rendering-a2ui
export const catalog = createA2UICatalog;
export type Handler = CopilotKitRequestHandler;
export type Image = ImageData;
