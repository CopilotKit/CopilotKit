/**
 * Custom React components for A2UI: `createCatalog` and the Zod prop schemas
 * of 1.x `@copilotkit/a2ui-renderer`. A separate entry, so that
 * `@copilotkit/a2ui/react` needs only React.
 */
export { createCatalog, ReactA2uiCatalog } from "./create-catalog";
export type {
  CatalogComponentDefinition,
  CatalogDefinitions,
  CatalogRenderers,
  ComponentRenderer,
  CreateCatalogOptions,
  PropsOf,
  RendererProps,
  ResolveA2uiProp,
  ResolveA2uiProps,
  ResolvedChildRef,
} from "./create-catalog";
export {
  DataBindingSchema,
  DynamicStringSchema,
  DynamicNumberSchema,
  DynamicBooleanSchema,
  DynamicStringListSchema,
  DataBindingSchemaV1,
  DynamicStringSchemaV1,
  DynamicNumberSchemaV1,
  DynamicBooleanSchemaV1,
  DynamicStringListSchemaV1,
  ChildListSchemaV1,
  ActionSchemaV1,
  CheckRuleSchemaV1,
} from "./schemas";
