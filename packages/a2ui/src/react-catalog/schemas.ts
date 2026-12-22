import { z } from "zod";

/**
 * Zod schemas that stand for an A2UI common type. `createCatalog` writes
 * each one as a `$ref` to that type, so the agent may send a literal, a
 * data binding or a function call where the type allows it.
 */
export const a2uiCommonTypes = z.registry<{ name: string }>();

function commonType<T extends z.ZodType>(name: string, schema: T) {
  a2uiCommonTypes.add(schema, { name });
  return schema;
}

const args = z.record(z.string(), z.unknown());

// v0.9 wire format: `{ path }` and `{ call }`.

/** A v0.9 data binding: `{ path: "/user/name" }`. */
export const DataBindingSchema = commonType(
  "DataBinding",
  z.object({ path: z.string() }),
);

const FunctionCallSchema = commonType(
  "FunctionCall",
  z.object({
    call: z.string(),
    args: args.optional(),
    returnType: z.string().optional(),
  }),
);

/** A string prop the agent may also bind (v0.9): a literal, `{ path }` or `{ call }`. */
export const DynamicStringSchema = commonType(
  "DynamicString",
  z.union([z.string(), DataBindingSchema, FunctionCallSchema]),
);

/** A number prop the agent may also bind (v0.9). */
export const DynamicNumberSchema = commonType(
  "DynamicNumber",
  z.union([z.number(), DataBindingSchema, FunctionCallSchema]),
);

/** A boolean prop the agent may also bind (v0.9). */
export const DynamicBooleanSchema = commonType(
  "DynamicBoolean",
  z.union([z.boolean(), DataBindingSchema, FunctionCallSchema]),
);

/** A string-list prop the agent may also bind (v0.9). */
export const DynamicStringListSchema = commonType(
  "DynamicStringList",
  z.union([z.array(z.string()), DataBindingSchema, FunctionCallSchema]),
);

// 1.0 wire format: `{ "@path" }` and `{ "@call" }`. The v0.9 keys are accepted too.

/** A 1.0 data binding: `{ "@path": "/user/name" }`. */
export const DataBindingSchemaV1 = commonType(
  "DataBinding",
  z.union([z.object({ "@path": z.string() }), z.object({ path: z.string() })]),
);

const FunctionCallSchemaV1 = commonType(
  "FunctionCall",
  z.union([
    z.object({
      "@call": z.string(),
      args: args.optional(),
      catalogId: z.string().optional(),
    }),
    z.object({ call: z.string(), args: args.optional() }),
  ]),
);

/** A string prop the agent may also bind (1.0). */
export const DynamicStringSchemaV1 = commonType(
  "DynamicString",
  z.union([z.string(), DataBindingSchemaV1, FunctionCallSchemaV1]),
);

/** A number prop the agent may also bind (1.0). */
export const DynamicNumberSchemaV1 = commonType(
  "DynamicNumber",
  z.union([z.number(), DataBindingSchemaV1, FunctionCallSchemaV1]),
);

/** A boolean prop the agent may also bind (1.0). */
export const DynamicBooleanSchemaV1 = commonType(
  "DynamicBoolean",
  z.union([z.boolean(), DataBindingSchemaV1, FunctionCallSchemaV1]),
);

/** A string-list prop the agent may also bind (1.0). */
export const DynamicStringListSchemaV1 = commonType(
  "DynamicStringList",
  z.union([z.array(z.string()), DataBindingSchemaV1, FunctionCallSchemaV1]),
);

/**
 * Child components: a list of ids, or a template `{ componentId, path }`
 * with one child per item of the array at `path`. The renderer gets a list
 * of ids and `{ id, basePath }` items to pass to `children`.
 */
export const ChildListSchemaV1 = commonType(
  "ChildList",
  z.union([
    z.array(z.string()),
    z.object({ componentId: z.string(), path: z.string() }),
  ]),
);

/**
 * A user action: an event for the agent, or a local function call. The
 * renderer gets a function that dispatches it.
 */
export const ActionSchemaV1 = commonType(
  "Action",
  z.union([
    z.object({
      event: z.object({
        name: z.string(),
        context: z.record(z.string(), z.unknown()).optional(),
      }),
    }),
    z.object({ functionCall: FunctionCallSchemaV1 }),
  ]),
);

/** One validation rule of an input: a boolean condition and its message. */
export const CheckRuleSchemaV1 = commonType(
  "CheckRule",
  z.object({ condition: DynamicBooleanSchemaV1, message: z.string() }),
);
