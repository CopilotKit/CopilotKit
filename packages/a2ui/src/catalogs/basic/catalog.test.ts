import { describe, expect, it } from "vitest";
import type { Catalog } from "../../catalog/catalog";
import {
  BASIC_CATALOG_ID,
  BASIC_CATALOG_ID_V09,
  BASIC_CATALOG_IDS,
  basicCatalog,
  basicCatalogV09,
  createBasicCatalog,
} from "./catalog";

interface WireComponent {
  id: string;
  component: string;
  [prop: string]: unknown;
}

const COMPONENT_NAMES = [
  "Text",
  "Image",
  "Icon",
  "Video",
  "AudioPlayer",
  "Row",
  "Column",
  "List",
  "Card",
  "Tabs",
  "Modal",
  "Divider",
  "Button",
  "TextField",
  "CheckBox",
  "ChoicePicker",
  "Slider",
  "DateTimeInput",
];

const FUNCTION_NAMES = [
  "required",
  "regex",
  "length",
  "numeric",
  "email",
  "formatString",
  "formatNumber",
  "formatCurrency",
  "formatDate",
  "pluralize",
  "openUrl",
  "and",
  "or",
  "not",
];

const EXPECTED_REFS = [
  ["Row", [{ path: ["children"], kind: "list" }]],
  ["Column", [{ path: ["children"], kind: "list" }]],
  ["List", [{ path: ["children"], kind: "list" }]],
  ["Card", [{ path: ["child"], kind: "single" }]],
  ["Tabs", [{ path: ["tabs", "*", "child"], kind: "single" }]],
  [
    "Modal",
    [
      { path: ["trigger"], kind: "single" },
      { path: ["content"], kind: "single" },
    ],
  ],
  ["Button", [{ path: ["child"], kind: "single" }]],
];

/** Components from the A2UI v0.9 spec examples, one or more per type. */
const V09_EXAMPLE: WireComponent[] = [
  { id: "root", component: "Card", child: "main-column" },
  {
    id: "header",
    component: "Column",
    children: ["title", "subtitle"],
    align: "center",
  },
  { id: "title", component: "Text", text: "Welcome back", variant: "h2" },
  {
    id: "email-field",
    component: "TextField",
    value: { path: "/email" },
    label: "Email",
    checks: [
      {
        condition: { call: "email", args: { value: { path: "/email" } } },
        message: "Please enter a valid email address",
      },
    ],
  },
  {
    id: "login-btn",
    component: "Button",
    child: "login-btn-text",
    variant: "primary",
    action: {
      event: { name: "login", context: { email: { path: "/email" } } },
    },
  },
  { id: "divider", component: "Divider" },
  {
    id: "signup-text",
    component: "Row",
    children: ["no-account", "signup-link"],
    justify: "center",
  },
  { id: "play-btn-icon", component: "Icon", name: { path: "/playIcon" } },
  { id: "coffee-icon", component: "Icon", name: "favorite" },
  {
    id: "terms-checkbox",
    component: "CheckBox",
    label: "I agree to the terms and conditions",
    value: { path: "/formData/agree" },
  },
  {
    id: "invite-image",
    component: "Image",
    url: "https://example.com/party.jpg",
    variant: "mediumFeature",
  },
  {
    id: "grid-list",
    component: "List",
    children: { path: "/assets", componentId: "row-template" },
    listStyle: "none",
  },
  {
    id: "date-input",
    component: "DateTimeInput",
    label: "Event Date & Time",
    value: { path: "/event/date" },
    enableDate: true,
    enableTime: true,
  },
  {
    id: "location-picker",
    component: "ChoicePicker",
    label: "Location",
    options: [
      { label: "Grand Ballroom", value: "ballroom" },
      { label: "Sunset Terrace", value: "terrace" },
    ],
    value: { path: "/event/location" },
    variant: "mutuallyExclusive",
    displayStyle: "chips",
  },
  { id: "trailer-video", component: "Video", url: { path: "/trailerUrl" } },
  { id: "progress", component: "Slider", value: { path: "/progress" }, max: 1 },
  {
    id: "audio-player",
    component: "AudioPlayer",
    url: { path: "/audioUrl" },
    description: { path: "/episodeTitle" },
  },
  {
    id: "tabs-container",
    component: "Tabs",
    tabs: [
      { title: "Overview", child: "overview-col" },
      { title: "Ingredients", child: "ingredients-list" },
    ],
  },
  {
    id: "modal",
    component: "Modal",
    trigger: "open-btn",
    content: "modal-content",
  },
];

/** Components from the A2UI 1.0 spec examples, one or more per type. */
const V10_EXAMPLE: WireComponent[] = [
  { id: "root", component: "Card", child: "main_column" },
  {
    id: "header",
    component: "Column",
    children: ["title", "subtitle"],
    align: "center",
  },
  { id: "title", component: "Text", text: "## Welcome back" },
  {
    id: "subtitle",
    component: "Text",
    text: "Sign in to your account",
    variant: "caption",
  },
  {
    id: "email_field",
    component: "TextField",
    value: { "@path": "/email" },
    label: "Email",
    placeholder: "you@example.com",
    "@checks": [
      {
        condition: { "@call": "email", args: { value: { "@path": "/email" } } },
        message: "Please enter a valid email address",
      },
    ],
  },
  {
    id: "signup_link",
    component: "Button",
    child: "signup_link_text",
    action: { event: { name: "signup", context: {} } },
  },
  { id: "divider", component: "Divider", axis: "horizontal" },
  {
    id: "signup_text",
    component: "Row",
    children: ["no_account", "signup_link"],
    justify: "center",
  },
  { id: "play_btn_icon", component: "Icon", name: { "@path": "/playIcon" } },
  {
    id: "custom_icon",
    component: "Icon",
    name: { svgPath: { "@path": "/iconPath" } },
  },
  {
    id: "terms_checkbox",
    component: "CheckBox",
    label: "I agree to the terms and conditions",
    value: { "@path": "/formData/agree" },
  },
  {
    id: "invite_image",
    component: "Image",
    url: "https://example.com/party.jpg",
    fit: "cover",
  },
  {
    id: "grid_list",
    component: "List",
    children: { path: "/assets", componentId: "row_template" },
  },
  {
    id: "date_input",
    component: "DateTimeInput",
    label: "Event Date & Time",
    value: { "@path": "/event/date" },
    enableDate: true,
  },
  {
    id: "location_picker",
    component: "ChoicePicker",
    options: [{ label: "Grand Ballroom", value: "ballroom" }],
    value: { "@path": "/event/location" },
    variant: "multipleSelection",
  },
  {
    id: "trailer_video",
    component: "Video",
    url: { "@path": "/trailerUrl" },
    posterUrl: "https://example.com/poster.jpg",
  },
  {
    id: "progress",
    component: "Slider",
    value: { "@path": "/progress" },
    max: 10,
    steps: 10,
  },
  {
    id: "audio_player",
    component: "AudioPlayer",
    url: { "@path": "/audioUrl" },
  },
  {
    id: "tabs_container",
    component: "Tabs",
    tabs: [{ title: "Overview", child: "overview_col" }],
  },
  {
    id: "modal_comp",
    component: "Modal",
    trigger: "open_btn",
    content: "modal_content",
  },
];

function issuesOf(catalog: Catalog, components: readonly WireComponent[]) {
  return components.flatMap((component) => {
    const issues = catalog.validateProps(component.component, component);
    return issues.length ? [{ id: component.id, issues }] : [];
  });
}

function issuePaths(catalog: Catalog, component: WireComponent) {
  return catalog
    .validateProps(component.component, component)
    .map((issue) => issue.path);
}

const versions = [
  ["v0.9", basicCatalogV09, BASIC_CATALOG_ID_V09, V09_EXAMPLE],
  ["v1.0", basicCatalog, BASIC_CATALOG_ID, V10_EXAMPLE],
] as const;

describe.each(versions)("basic catalog %s", (_, catalog, id, example) => {
  it("has its catalog id", () => {
    expect(catalog.id).toBe(id);
  });

  it("has the 18 basic components and the 14 basic functions", () => {
    expect([...catalog.components.keys()]).toEqual(COMPONENT_NAMES);
    expect([...catalog.functions.keys()].sort()).toEqual(
      [...FUNCTION_NAMES].sort(),
    );
  });

  it("maps the child references of the container components", () => {
    const withRefs = [...catalog.refMap].filter(([, refs]) => refs.length);
    expect(withRefs).toEqual(EXPECTED_REFS);
  });

  it("accepts the components of the spec examples", () => {
    expect(new Set(example.map((c) => c.component))).toEqual(
      new Set(COMPONENT_NAMES),
    );
    expect(issuesOf(catalog, example)).toEqual([]);
  });

  it("rejects a value outside an enum", () => {
    const row = { id: "r", component: "Row", children: [], justify: "left" };
    expect(issuePaths(catalog, row)).toEqual(["/justify"]);
  });

  it("rejects a component without a required prop", () => {
    const button = { id: "b", component: "Button", child: "label" };
    expect(issuePaths(catalog, button)).toEqual(["/action"]);
  });

  it("rejects an unknown prop", () => {
    const card = { id: "c", component: "Card", child: "x", color: "red" };
    expect(issuePaths(catalog, card)).toEqual(["/color"]);
  });
});

describe("version differences", () => {
  it("accepts Text heading variants in v0.9 only", () => {
    const heading = { id: "t", component: "Text", text: "Hi", variant: "h1" };
    expect(issuePaths(basicCatalogV09, heading)).toEqual([]);
    expect(issuePaths(basicCatalog, heading)).toEqual(["/variant"]);
  });

  it("takes checks as `checks` in v0.9 and `@checks` in v1.0", () => {
    const rule = { condition: { "@path": "/ok" } };
    const v09Checks = { id: "c", component: "CheckBox", label: "OK" };
    const withChecks = { ...v09Checks, value: true, checks: [rule] };
    const withAtChecks = { ...v09Checks, value: true, "@checks": [rule] };
    expect(issuePaths(basicCatalog, withChecks)).toEqual(["/checks"]);
    expect(issuePaths(basicCatalog, withAtChecks)).toEqual([]);
    expect(issuePaths(basicCatalogV09, withAtChecks)).toEqual(["/@checks"]);
  });

  it("requires a TextField value in v1.0 only", () => {
    const field = { id: "f", component: "TextField", label: "Name" };
    expect(issuePaths(basicCatalogV09, field)).toEqual([]);
    expect(issuePaths(basicCatalog, field)).toEqual(["/value"]);
  });

  it("takes Slider steps (at least 1) in v1.0 only", () => {
    const slider = { id: "s", component: "Slider", value: 1, max: 5 };
    expect(issuePaths(basicCatalog, { ...slider, steps: 0 })).toEqual([
      "/steps",
    ]);
    expect(issuePaths(basicCatalogV09, { ...slider, steps: 5 })).toEqual([
      "/steps",
    ]);
  });
});

describe("BASIC_CATALOG_IDS", () => {
  it("lists both spec ids and the short v0.9 id agents send", () => {
    expect(BASIC_CATALOG_IDS).toEqual([
      "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
      "https://a2ui.org/specification/v0_9/catalogs/basic/catalog.json",
      "https://a2ui.org/specification/v0_9/basic_catalog.json",
    ]);
  });
});

describe("createBasicCatalog", () => {
  const context = { isUserActivated: false };

  it("builds the v1.0 catalog by default, with structured validation results", () => {
    const catalog = createBasicCatalog();
    expect(catalog.id).toBe(BASIC_CATALOG_ID);
    expect(
      issuePaths(catalog, {
        id: "t",
        component: "Text",
        text: "x",
        variant: "h1",
      }),
    ).toEqual(["/variant"]);
    expect(
      catalog.getFunction("required")?.execute({ value: "x" }, context),
    ).toEqual({ valid: true });
  });

  it("builds the v0.9 catalog, whose validators return booleans", () => {
    const catalog = createBasicCatalog({ version: "v0.9" });
    expect(catalog.id).toBe(BASIC_CATALOG_ID_V09);
    expect(
      catalog.getFunction("required")?.execute({ value: "x" }, context),
    ).toBe(true);
  });

  it("formats numbers in the given locale", () => {
    const catalog = createBasicCatalog({ locale: "de-DE" });
    expect(
      catalog.getFunction("formatNumber")?.execute({ value: 1234.5 }, context),
    ).toBe("1.234,5");
  });
});
