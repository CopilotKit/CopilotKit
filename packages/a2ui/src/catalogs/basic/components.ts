import { commonTypeRef } from "../../catalog/catalog";
import type { ComponentApi, JsonSchema } from "../../types";

const DYNAMIC_STRING = commonTypeRef("DynamicString");
const CHILD = commonTypeRef("ComponentId");
const CHILD_LIST = commonTypeRef("ChildList");
const CHECKS = {
  type: "array",
  items: commonTypeRef("CheckRule"),
} satisfies JsonSchema;

const choice = (values: readonly string[], fallback: string) =>
  ({ type: "string", enum: values, default: fallback }) satisfies JsonSchema;

const closed = (
  properties: Record<string, JsonSchema>,
  required: readonly string[] = [],
) =>
  ({
    type: "object",
    properties,
    required,
    additionalProperties: false,
  }) satisfies JsonSchema;

const api = (
  name: string,
  properties: Record<string, JsonSchema>,
  required?: readonly string[],
) => ({ name, schema: closed(properties, required) }) satisfies ComponentApi;

/** The `checks` key: `checks` in v0.9, `@checks` in v1.0. */
type ChecksKey = "checks" | "@checks";

const checkable = (
  checksKey: ChecksKey,
  name: string,
  properties: Record<string, JsonSchema>,
  required: readonly string[],
) => api(name, { [checksKey]: CHECKS, ...properties }, required);

const JUSTIFY = choice(
  [
    "start",
    "center",
    "end",
    "spaceBetween",
    "spaceAround",
    "spaceEvenly",
    "stretch",
  ],
  "start",
);
const ALIGN = choice(["start", "center", "end", "stretch"], "stretch");

const layout = (name: string) =>
  api(name, { children: CHILD_LIST, justify: JUSTIFY, align: ALIGN }, [
    "children",
  ]);

/**
 * `name` is an icon name, `{ svgPath }`, or a binding. The spec lists 59
 * icon names; the schema accepts any string so a renderer can offer more.
 */
const icon = (svgPath: JsonSchema) =>
  api(
    "Icon",
    {
      name: {
        anyOf: [
          { type: "string" },
          closed({ svgPath }, ["svgPath"]),
          commonTypeRef("DataBinding"),
        ],
      },
    },
    ["name"],
  );

const IMAGE = api(
  "Image",
  {
    url: DYNAMIC_STRING,
    description: DYNAMIC_STRING,
    fit: choice(["contain", "cover", "fill", "none", "scaleDown"], "fill"),
    variant: choice(
      [
        "icon",
        "avatar",
        "smallFeature",
        "mediumFeature",
        "largeFeature",
        "header",
      ],
      "mediumFeature",
    ),
  },
  ["url"],
);

const AUDIO_PLAYER = api(
  "AudioPlayer",
  { url: DYNAMIC_STRING, description: DYNAMIC_STRING },
  ["url"],
);

const ROW = layout("Row");
const COLUMN = layout("Column");

const LIST_PROPS = {
  children: CHILD_LIST,
  direction: choice(["vertical", "horizontal"], "vertical"),
  align: ALIGN,
};

const CARD = api("Card", { child: CHILD }, ["child"]);

const TABS = api(
  "Tabs",
  {
    tabs: {
      type: "array",
      items: closed({ title: DYNAMIC_STRING, child: CHILD }, [
        "title",
        "child",
      ]),
    },
  },
  ["tabs"],
);

const MODAL = api("Modal", { trigger: CHILD, content: CHILD }, [
  "trigger",
  "content",
]);

const DIVIDER = api("Divider", {
  axis: choice(["horizontal", "vertical"], "horizontal"),
});

const TEXT_FIELD_VARIANT = choice(
  ["longText", "number", "shortText", "obscured"],
  "shortText",
);

/** The props of the input components that differ between versions. */
interface VersionedInputs {
  checksKey: ChecksKey;
  textField: Record<string, JsonSchema>;
  textFieldRequired: readonly string[];
  slider: Record<string, JsonSchema>;
}

const inputs = ({
  checksKey,
  textField,
  textFieldRequired,
  slider,
}: VersionedInputs) => [
  checkable(
    checksKey,
    "Button",
    {
      child: CHILD,
      variant: choice(["default", "primary", "borderless"], "default"),
      action: commonTypeRef("Action"),
    },
    ["child", "action"],
  ),
  checkable(
    checksKey,
    "TextField",
    {
      label: DYNAMIC_STRING,
      value: DYNAMIC_STRING,
      variant: TEXT_FIELD_VARIANT,
      ...textField,
    },
    textFieldRequired,
  ),
  checkable(
    checksKey,
    "CheckBox",
    { label: DYNAMIC_STRING, value: commonTypeRef("DynamicBoolean") },
    ["label", "value"],
  ),
  checkable(
    checksKey,
    "ChoicePicker",
    {
      label: DYNAMIC_STRING,
      variant: choice(
        ["multipleSelection", "mutuallyExclusive"],
        "mutuallyExclusive",
      ),
      options: {
        type: "array",
        items: closed({ label: DYNAMIC_STRING, value: { type: "string" } }, [
          "label",
          "value",
        ]),
      },
      value: commonTypeRef("DynamicStringList"),
      displayStyle: choice(["checkbox", "chips"], "checkbox"),
      filterable: { type: "boolean", default: false },
    },
    ["options", "value"],
  ),
  checkable(
    checksKey,
    "Slider",
    {
      label: DYNAMIC_STRING,
      min: { type: "number", default: 0 },
      max: { type: "number" },
      value: commonTypeRef("DynamicNumber"),
      ...slider,
    },
    ["value", "max"],
  ),
  checkable(
    checksKey,
    "DateTimeInput",
    {
      value: DYNAMIC_STRING,
      enableDate: { type: "boolean", default: false },
      enableTime: { type: "boolean", default: false },
      min: DYNAMIC_STRING,
      max: DYNAMIC_STRING,
      label: DYNAMIC_STRING,
    },
    ["value"],
  ),
];

/**
 * The 18 components of the A2UI v0.9 basic catalog
 * (`https://a2ui.org/specification/v0_9/catalogs/basic/catalog.json`).
 */
export const BASIC_COMPONENTS_V09: readonly ComponentApi[] = [
  api(
    "Text",
    {
      text: DYNAMIC_STRING,
      variant: choice(
        ["h1", "h2", "h3", "h4", "h5", "caption", "body"],
        "body",
      ),
    },
    ["text"],
  ),
  IMAGE,
  icon({ type: "string" }),
  api("Video", { url: DYNAMIC_STRING }, ["url"]),
  AUDIO_PLAYER,
  ROW,
  COLUMN,
  api(
    "List",
    {
      ...LIST_PROPS,
      listStyle: { type: "string", enum: ["ordered", "unordered", "none"] },
    },
    ["children"],
  ),
  CARD,
  TABS,
  MODAL,
  DIVIDER,
  ...inputs({
    checksKey: "checks",
    textField: { validationRegexp: { type: "string" } },
    textFieldRequired: ["label"],
    slider: {},
  }),
];

/**
 * The 18 components of the A2UI 1.0 basic catalog
 * (`https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json`).
 */
export const BASIC_COMPONENTS: readonly ComponentApi[] = [
  api(
    "Text",
    { text: DYNAMIC_STRING, variant: choice(["caption", "body"], "body") },
    ["text"],
  ),
  IMAGE,
  icon(DYNAMIC_STRING),
  api("Video", { url: DYNAMIC_STRING, posterUrl: DYNAMIC_STRING }, ["url"]),
  AUDIO_PLAYER,
  ROW,
  COLUMN,
  api("List", LIST_PROPS, ["children"]),
  CARD,
  TABS,
  MODAL,
  DIVIDER,
  ...inputs({
    checksKey: "@checks",
    textField: { placeholder: DYNAMIC_STRING },
    textFieldRequired: ["label", "value"],
    slider: { steps: { type: "integer", minimum: 1 } },
  }),
];
