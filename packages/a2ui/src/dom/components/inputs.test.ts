import { afterEach, describe, expect, it } from "vitest";
import {
  BASIC_CATALOG_ID,
  BASIC_CATALOG_ID_V09,
  basicCatalog,
  basicCatalogV09,
} from "../../catalogs/basic/catalog";
import { MessageProcessor } from "../../processing/message-processor";
import type { ErrorMessage } from "../../processing/outbound";
import type {
  A2uiErrorPayload,
  ActionPayload,
} from "../../state/surface-model";
import type {
  A2uiMessage,
  ComponentInstance,
  ProtocolVersion,
} from "../../types";
import { el, setText } from "../bind";
import { renderSurface } from "../renderer";
import type { DomComponentRenderer } from "../renderer";
import { inputComponents, inputStyles } from "./inputs";

const Text: DomComponentRenderer = (ctx) => {
  const span = el(ctx.document, "span", { class: "text" });
  ctx.prop("text", (text) => setText(span, text));
  return span;
};

const components = { ...inputComponents, Text };

type Data = Readonly<Record<string, unknown>>;

let cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups) cleanup();
  cleanups = [];
});

/** Types `value` into a control the way a user does: set it, then fire `input`. */
function type(control: HTMLInputElement | HTMLTextAreaElement, value: string) {
  control.value = value;
  control.dispatchEvent(new Event("input", { bubbles: true }));
}

/** A binding to `path` in the dialect of `version`. */
function at(version: ProtocolVersion, path: string) {
  return version === "v0.9" ? { path } : { "@path": path };
}

/** A check rule that fails while `path` is empty. */
function requiredCheck(
  version: ProtocolVersion,
  path: string,
  message: string,
) {
  const condition =
    version === "v0.9"
      ? { call: "required", args: { value: at(version, path) } }
      : { "@call": "required", args: { value: at(version, path) } };
  return {
    [version === "v0.9" ? "checks" : "@checks"]: [{ condition, message }],
  };
}

function messages(
  version: ProtocolVersion,
  surfaceId: string,
  list: ComponentInstance[],
  data: Data,
): A2uiMessage[] {
  if (version === "v0.9") {
    return [
      {
        version: "v0.9",
        createSurface: { surfaceId, catalogId: BASIC_CATALOG_ID_V09 },
      },
      { version: "v0.9", updateComponents: { surfaceId, components: list } },
      {
        version: "v0.9",
        updateDataModel: { surfaceId, path: "/", value: data },
      },
    ];
  }
  return [
    {
      version: "1.0",
      createSurface: { surfaceId, catalogId: BASIC_CATALOG_ID },
    },
    { version: "1.0", updateComponents: { surfaceId, components: list } },
    { version: "1.0", updateDataModel: { surfaceId, path: "/", value: data } },
  ];
}

function setup(
  version: ProtocolVersion,
  list: ComponentInstance[],
  data: Data = {},
  container: HTMLElement = document.createElement("div"),
) {
  const errors: ErrorMessage[] = [];
  const surfaceErrors: A2uiErrorPayload[] = [];
  const processor = new MessageProcessor(
    [basicCatalog, basicCatalogV09],
    undefined,
    { errorHandler: (error) => void errors.push(error) },
  );
  document.body.append(container);
  cleanups.push(() => {
    processor.dispose();
    container.remove();
  });

  const show = (surfaceId: string) => {
    processor.processMessages(messages(version, surfaceId, list, data));
    const surface = processor.getSurface(surfaceId);
    if (!surface) throw new Error(`Surface ${surfaceId} was not created`);
    surface.onError.subscribe((error) => void surfaceErrors.push(error));
    const view = renderSurface(surface, container, { components });
    cleanups.push(view.dispose);
    return surface;
  };

  const surface = show("main");
  expect(errors).toEqual([]);
  const actions: ActionPayload[] = [];
  surface.onAction.subscribe((action) => void actions.push(action));

  const one = <T extends Element>(selector: string, kind: new () => T) => {
    const found = container.querySelector(selector);
    if (!(found instanceof kind)) {
      throw new Error(`No ${kind.name} at ${selector}`);
    }
    return found;
  };
  const all = <T extends Element>(selector: string, kind: new () => T) =>
    [...container.querySelectorAll(selector)].filter(
      (found): found is T => found instanceof kind,
    );
  const set = (path: string, value: unknown) =>
    surface.dataModel.set(path, value);
  const get = (path: string) => surface.dataModel.get(path);
  return {
    surface,
    show,
    surfaceErrors,
    actions,
    container,
    one,
    all,
    set,
    get,
  };
}

const VERSIONS = ["v0.9", "v1.0"] as const;

describe.each(VERSIONS)("TextField on %s", (version) => {
  const textField = (props: Data = {}): ComponentInstance => ({
    id: "root",
    component: "TextField",
    label: "Name",
    value: at(version, "/name"),
    ...props,
  });

  it("shows the bound value, writes typing back, and follows data changes", () => {
    const { one, set, get } = setup(version, [textField()], {
      name: "Ada",
    });
    const input = one("input", HTMLInputElement);
    const label = one("label", HTMLLabelElement);
    expect(input.type).toBe("text");
    expect(input.value).toBe("Ada");
    expect(label.htmlFor).toBe(input.id);
    expect(label.textContent).toBe("Name");

    type(input, "Grace");
    expect(get("/name")).toBe("Grace");

    set("/name", "Linus");
    expect(input.value).toBe("Linus");
  });

  it.each([
    ["longText", "textarea", ""],
    ["obscured", "input", "password"],
    ["number", "input", "number"],
  ] as const)("renders the %s variant as %s %s", (variant, tag, inputType) => {
    const { container } = setup(version, [textField({ variant })]);
    const control = container.querySelector(".a2ui-field__control");
    expect(control?.tagName.toLowerCase()).toBe(tag);
    expect(control?.getAttribute("type") ?? "").toBe(inputType);
  });

  it("writes a number for the number variant and keeps what the user typed", () => {
    const { one, get } = setup(version, [textField({ variant: "number" })], {
      name: 1,
    });
    const input = one("input", HTMLInputElement);
    expect(input.inputMode).toBe("decimal");

    type(input, "2.50");
    expect(get("/name")).toBe(2.5);
    expect(input.value).toBe("2.50");
  });

  it("marks the field invalid and links the check message while a check fails", () => {
    const { one } = setup(
      version,
      [textField(requiredCheck(version, "/name", "Name is required"))],
      { name: "" },
    );
    const input = one("input", HTMLInputElement);
    const error = one(".a2ui-field__error", HTMLDivElement);
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.getAttribute("aria-describedby")).toBe(error.id);
    expect(error.getAttribute("aria-live")).toBe("polite");
    expect(error.textContent).toBe("Name is required");

    type(input, "Ada");
    expect(input.hasAttribute("aria-invalid")).toBe(false);
    expect(input.hasAttribute("aria-describedby")).toBe(false);
    expect(error.textContent).toBe("");
  });
});

describe("TextField version differences", () => {
  it("shows the v1.0 placeholder", () => {
    const { one } = setup("v1.0", [
      {
        id: "root",
        component: "TextField",
        label: "Email",
        value: { "@path": "/email" },
        placeholder: "ada@example.com",
      },
    ]);
    expect(one("input", HTMLInputElement).placeholder).toBe("ada@example.com");
  });

  it("validates typing against the v0.9 validationRegexp", () => {
    const { one } = setup("v0.9", [
      {
        id: "root",
        component: "TextField",
        label: "Zip",
        value: { path: "/zip" },
        validationRegexp: "^\\d{5}$",
      },
    ]);
    const input = one("input", HTMLInputElement);
    const error = one(".a2ui-field__error", HTMLDivElement);
    expect(input.hasAttribute("aria-invalid")).toBe(false);

    type(input, "12a");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(error.textContent).toBe("Value does not match required pattern.");

    type(input, "12345");
    expect(input.hasAttribute("aria-invalid")).toBe(false);
  });

  it("reports an unsafe v0.9 validationRegexp and does not run it", () => {
    const field = setup("v0.9", [
      {
        id: "root",
        component: "TextField",
        label: "Name",
        value: { path: "/name" },
        validationRegexp: "(a+)+$",
      },
    ]);
    const input = field.one("input", HTMLInputElement);

    type(input, "aaaa!");

    expect(input.hasAttribute("aria-invalid")).toBe(false);
    expect(field.surfaceErrors.map((error) => error.code)).toEqual([
      "EXPRESSION_ERROR",
    ]);
  });
});

describe.each(VERSIONS)("CheckBox on %s", (version) => {
  it("binds checked both ways and labels the box", () => {
    const { one, set, get } = setup(
      version,
      [
        {
          id: "root",
          component: "CheckBox",
          label: "Agree",
          value: at(version, "/ok"),
        },
      ],
      { ok: true },
    );
    const input = one("input", HTMLInputElement);
    expect(input.type).toBe("checkbox");
    expect(input.checked).toBe(true);
    expect(one("label", HTMLLabelElement).htmlFor).toBe(input.id);
    expect(input.labels?.[0]?.textContent).toBe("Agree");

    input.click();
    expect(get("/ok")).toBe(false);

    set("/ok", true);
    expect(input.checked).toBe(true);
  });
});

describe.each(VERSIONS)("ChoicePicker on %s", (version) => {
  const OPTIONS = [
    { label: "Red", value: "r" },
    { label: "Green", value: "g" },
    { label: "Blue", value: "b" },
  ];
  const picker = (props: Data = {}): ComponentInstance => ({
    id: "root",
    component: "ChoicePicker",
    label: "Colors",
    options: OPTIONS,
    value: at(version, "/colors"),
    ...props,
  });

  it("renders a radio group in a fieldset and writes the one choice as an array", () => {
    const { container, all, get, set } = setup(version, [picker()], {
      colors: ["g"],
    });
    expect(container.querySelector("fieldset legend")?.textContent).toBe(
      "Colors",
    );
    const radios = all("input[type=radio]", HTMLInputElement);
    expect(radios.map((radio) => radio.checked)).toEqual([false, true, false]);
    expect(radios.map((radio) => radio.labels?.[0]?.textContent)).toEqual([
      "Red",
      "Green",
      "Blue",
    ]);

    radios[2]!.click();
    expect(get("/colors")).toEqual(["b"]);

    set("/colors", ["r"]);
    expect(radios.map((radio) => radio.checked)).toEqual([true, false, false]);
  });

  it("toggles checkboxes in multipleSelection mode", () => {
    const { all, get } = setup(
      version,
      [picker({ variant: "multipleSelection" })],
      { colors: ["r"] },
    );
    const boxes = all("input[type=checkbox]", HTMLInputElement);
    expect(boxes).toHaveLength(3);

    boxes[2]!.click();
    expect(get("/colors")).toEqual(["r", "b"]);

    boxes[0]!.click();
    expect(get("/colors")).toEqual(["b"]);
  });

  it("gives each surface its own radio group name", () => {
    const { show, all } = setup(version, [picker()], { colors: [] });
    show("second");
    const names = new Set(
      all("input[type=radio]", HTMLInputElement).map((radio) => radio.name),
    );
    expect(names.size).toBe(2);
  });

  it("hides the options whose label does not contain the filter text", () => {
    const { one, all } = setup(version, [picker({ filterable: true })]);
    const search = one("input[type=search]", HTMLInputElement);
    expect(search.getAttribute("aria-label")).toBe("Filter options");
    const visible = () =>
      all(".a2ui-choice__option", HTMLLabelElement)
        .filter((row) => !row.hidden)
        .map((row) => row.textContent);

    type(search, "RE");
    expect(visible()).toEqual(["Red", "Green"]);

    type(search, "");
    expect(visible()).toEqual(["Red", "Green", "Blue"]);
  });

  it("keeps native inputs for the chips style", () => {
    const { container, all } = setup(version, [
      picker({ displayStyle: "chips" }),
    ]);
    expect(container.querySelector(".a2ui-choice--chips")).not.toBeNull();
    expect(all("input[type=radio]", HTMLInputElement)).toHaveLength(3);
  });
});

describe.each(VERSIONS)("Slider on %s", (version) => {
  it("binds the number both ways and shows it in an output", () => {
    const { one, set, get } = setup(
      version,
      [
        {
          id: "root",
          component: "Slider",
          label: "Volume",
          min: 10,
          max: 20,
          value: at(version, "/volume"),
        },
      ],
      { volume: 15 },
    );
    const input = one("input", HTMLInputElement);
    const output = one("output", HTMLOutputElement);
    expect([input.type, input.min, input.max, input.value]).toEqual([
      "range",
      "10",
      "20",
      "15",
    ]);
    expect(output.textContent).toBe("15");
    expect(one("label", HTMLLabelElement).htmlFor).toBe(input.id);

    type(input, "18");
    expect(get("/volume")).toBe(18);
    expect(output.textContent).toBe("18");

    set("/volume", 12);
    expect(input.value).toBe("12");
    expect(output.textContent).toBe("12");
  });
});

describe("Slider version differences", () => {
  it("turns v1.0 steps into the step size", () => {
    const { one } = setup("v1.0", [
      {
        id: "root",
        component: "Slider",
        min: 0,
        max: 10,
        steps: 4,
        value: { "@path": "/v" },
      },
    ]);
    expect(one("input", HTMLInputElement).step).toBe("2.5");
  });
});

describe.each(VERSIONS)("DateTimeInput on %s", (version) => {
  const dateTime = (props: Data): ComponentInstance => ({
    id: "root",
    component: "DateTimeInput",
    label: "When",
    value: at(version, "/when"),
    ...props,
  });

  it("uses a date input by default and writes YYYY-MM-DD", () => {
    const { one, get } = setup(version, [dateTime({})], {
      when: "2026-03-04T10:30:00Z",
    });
    const input = one("input", HTMLInputElement);
    expect(input.type).toBe("date");
    expect(input.value).toBe("2026-03-04");
    expect(one("label", HTMLLabelElement).htmlFor).toBe(input.id);

    type(input, "2026-05-06");
    expect(get("/when")).toBe("2026-05-06");
  });

  it("uses a time input for enableTime and writes HH:MM", () => {
    const { one, get } = setup(version, [dateTime({ enableTime: true })], {
      when: "2026-03-04T10:30:00Z",
    });
    const input = one("input", HTMLInputElement);
    expect(input.type).toBe("time");
    expect(input.value).toBe("10:30");

    type(input, "07:15");
    expect(get("/when")).toBe("07:15");
  });

  it("uses datetime-local for both, writes seconds, and cuts the zone from min and max", () => {
    const { one, get } = setup(
      version,
      [
        dateTime({
          enableDate: true,
          enableTime: true,
          min: "2026-01-01T00:00:00Z",
          max: "2026-12-31T23:59:59+02:00",
        }),
      ],
      { when: "2026-03-04T10:30:15.250Z" },
    );
    const input = one("input", HTMLInputElement);
    expect(input.type).toBe("datetime-local");
    expect(input.value).toBe("2026-03-04T10:30");
    expect([input.min, input.max]).toEqual([
      "2026-01-01T00:00",
      "2026-12-31T23:59",
    ]);

    type(input, "2026-03-05T11:45");
    expect(get("/when")).toBe("2026-03-05T11:45:00");
  });
});

describe.each(VERSIONS)("Button on %s", (version) => {
  const button = (props: Data = {}): ComponentInstance[] => [
    {
      id: "root",
      component: "Button",
      child: "label",
      variant: "primary",
      action: {
        event: { name: "greet", context: { who: at(version, "/who") } },
      },
      ...props,
    },
    { id: "label", component: "Text", text: "Send" },
  ];

  it("dispatches the action with its resolved context on click", async () => {
    const { one, actions } = setup(version, button(), { who: "Ada" });
    const element = one("button", HTMLButtonElement);
    expect(element.type).toBe("button");
    expect(element.className).toBe("a2ui-button a2ui-button--primary");
    expect(element.textContent).toBe("Send");

    element.click();
    await Promise.resolve();

    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      name: "greet",
      surfaceId: "main",
      sourceComponentId: "root",
      context: { who: "Ada" },
    });
  });

  it("does not submit a host form", () => {
    const form = document.createElement("form");
    let submits = 0;
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      submits += 1;
    });
    const { one } = setup(version, button(), { who: "Ada" }, form);

    one("button", HTMLButtonElement).click();

    expect(submits).toBe(0);
  });

  it("is aria-disabled and sends nothing while a check fails", async () => {
    const { one, actions, set } = setup(
      version,
      button(requiredCheck(version, "/who", "Who is required")),
      { who: "" },
    );
    const element = one("button", HTMLButtonElement);
    expect(element.getAttribute("aria-disabled")).toBe("true");

    element.click();
    await Promise.resolve();
    expect(actions).toEqual([]);

    set("/who", "Ada");
    expect(element.hasAttribute("aria-disabled")).toBe(false);
    element.click();
    await Promise.resolve();
    expect(actions.map((action) => action.context)).toEqual([{ who: "Ada" }]);
  });
});

describe("inputStyles", () => {
  it("keeps every rule at zero specificity", () => {
    const rules = inputStyles.trim().split("\n");
    expect(rules.every((rule) => rule.startsWith(":where("))).toBe(true);
  });
});
