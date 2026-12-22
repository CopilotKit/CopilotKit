import {
  GenerateSandboxedUiArgsSchema,
  OpenGenerativeUIContentSchema as ContentSchema,
} from "@copilotkit/vue";
// TODO(copilotkit-2.0): `CopilotA2UIRecovery` was removed in 2.0, with `readA2UILifecycleContent` and the other A2UI exports of `@copilotkit/angular`. Delete the code that reads it. A failed A2UI recovery shows as a generative UI surface with status `"error"`. To show that state, pass a `chatCard` component to `provideGenerativeUI` from "@copilotkit/angular/generative-ui". See https://docs.copilotkit.ai/migrate/generative-ui-2.0
import { CopilotA2UIRecovery } from "@copilotkit/angular";
import { z } from "zod";

// TODO(copilotkit-2.0): `Catalog` was removed with `@copilotkit/a2ui-renderer` in 2.0. Use `createCatalog(definitions, renderers, { catalogId, includeBasicCatalog })` from "@copilotkit/a2ui/react-catalog". See https://docs.copilotkit.ai/migrate/generative-ui-2.0#keep-rendering-a2ui
declare const catalog: Catalog<{ name: string; schema: z.ZodTypeAny }>;
declare const recovery: CopilotA2UIRecovery;

// TODO(copilotkit-2.0): `filterCatalog` was removed with `@copilotkit/a2ui-renderer` in 2.0. Pass `createCatalog` from "@copilotkit/a2ui/react-catalog" only the components you want. `includeBasicCatalog: true` adds the basic components. See https://docs.copilotkit.ai/migrate/generative-ui-2.0#keep-rendering-a2ui
export const visible = filterCatalog<{ name: string; schema: z.ZodTypeAny }>(
  catalog,
  (name) => name !== "Badge",
);

export function readContent(value: unknown) {
  // TODO(copilotkit-2.0): `OpenGenerativeUIContentSchema` is a Standard Schema in 2.0, not a zod schema, so `.parse()` does not exist. Use `OpenGenerativeUIContentSchema["~standard"].validate(value)`: it returns `{ value }` or `{ issues }` and does not throw. See https://docs.copilotkit.ai/migrate/generative-ui-2.0
  const content = ContentSchema.parse(value);
  return content.html;
}

export function isArgs(value: unknown) {
  // TODO(copilotkit-2.0): `GenerateSandboxedUiArgsSchema` is a Standard Schema in 2.0, not a zod schema, so `.safeParse()` does not exist. Use `GenerateSandboxedUiArgsSchema["~standard"].validate(value)`: it returns `{ value }` or `{ issues }` and does not throw. See https://docs.copilotkit.ai/migrate/generative-ui-2.0
  return GenerateSandboxedUiArgsSchema.safeParse(value).success;
}

// TODO(copilotkit-2.0): `OpenGenerativeUIContentSchema` is a Standard Schema in 2.0, not a zod schema, so `.shape` does not exist. It has only `["~standard"]`. See https://docs.copilotkit.ai/migrate/generative-ui-2.0
export const shape = ContentSchema.shape;

// TODO(copilotkit-2.0): `OpenGenerativeUIContentSchema` is a Standard Schema in 2.0, not a zod schema, so it cannot be part of a zod schema. Write the fields in zod yourself, or validate with `OpenGenerativeUIContentSchema["~standard"].validate(value)`. See https://docs.copilotkit.ai/migrate/generative-ui-2.0
export const message = z.object({ content: ContentSchema });

export const status = recovery.lifecycle().status;
