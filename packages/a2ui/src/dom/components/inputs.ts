import {
  RegexImplementation,
  coerceDynamicBoolean,
  coerceToString,
} from "../../functions/basic-functions";
import { isRecord } from "../../utils";
import { asNumber, asStringArray, el, setAttr, setText } from "../bind";
import type {
  DomCatalog,
  DomComponentRenderer,
  DomRenderContext,
} from "../renderer";

type DateTimeType = "date" | "time" | "datetime-local";

const BUTTON_VARIANTS = new Set(["default", "primary", "borderless"]);
const TEXT_TYPES: Readonly<Record<string, string>> = {
  number: "number",
  obscured: "password",
};

/** The visible label, bound to the `label` prop; hidden while empty. */
function fieldLabel(
  ctx: DomRenderContext,
  tag: "label" | "legend",
  controlId?: string,
) {
  const label = el(ctx.document, tag, {
    class: "a2ui-field__label",
    for: controlId,
  });
  ctx.prop("label", (value) => {
    setText(label, value);
    label.hidden = label.textContent === "";
  });
  return label;
}

/**
 * The error messages of the component's checks plus `extra` ones, shown at
 * once (as `@a2ui/web_core` does) in a polite live region that the controls
 * reference with `aria-describedby` while they are invalid.
 */
function feedback(ctx: DomRenderContext, controls: readonly Element[]) {
  const id = ctx.uniqueId("error");
  const element = el(ctx.document, "div", {
    id,
    class: "a2ui-field__error",
    "aria-live": "polite",
  });
  let checkMessages: string[] = [];
  let extraMessages: string[] = [];
  const update = () => {
    const messages = [...checkMessages, ...extraMessages];
    const isInvalid = messages.length > 0;
    element.replaceChildren(
      ...messages.map((message) => el(ctx.document, "span", {}, [message])),
    );
    for (const control of controls) {
      setAttr(control, "aria-invalid", isInvalid ? "true" : null);
      setAttr(control, "aria-describedby", isInvalid ? id : null);
    }
  };
  ctx.checks((result) => {
    checkMessages = result.messages;
    update();
  });
  return {
    element,
    setExtra(messages: string[]) {
      extraMessages = messages;
      update();
    },
  };
}

/**
 * The messages of the v0.9 `validationRegexp` for a value. Uses the basic
 * `regex` function, so unsafe patterns are refused (and reported once).
 * An empty value passes: `required` is a separate check.
 */
function patternCheck(ctx: DomRenderContext, pattern: unknown) {
  if (typeof pattern !== "string") return () => [];
  const test = (value: string) => {
    const result = RegexImplementation.execute(
      { value, pattern },
      { isUserActivated: false },
    );
    return isRecord(result) && result.valid === false
      ? [coerceToString(result.message)]
      : [];
  };
  try {
    test("");
  } catch (error) {
    ctx.reportError(error);
    return () => [];
  }
  return (value: string) => (value === "" ? [] : test(value));
}

function field(ctx: DomRenderContext, name: string, children: readonly Node[]) {
  return el(ctx.document, "div", { class: `a2ui-field a2ui-${name}` }, [
    ...children,
  ]);
}

/** A `<button type="button">` around its child; dispatches `action` while its checks pass. */
export const ButtonRenderer: DomComponentRenderer = (ctx) => {
  const { child } = ctx.props;
  const button = el(ctx.document, "button", { type: "button" }, [
    typeof child === "string" ? ctx.renderChild(child) : null,
  ]);
  ctx.prop("variant", (variant) => {
    const name =
      typeof variant === "string" && BUTTON_VARIANTS.has(variant)
        ? variant
        : "default";
    button.className = `a2ui-button a2ui-button--${name}`;
  });
  let isValid = true;
  ctx.checks((result) => {
    isValid = result.valid;
    setAttr(button, "aria-disabled", isValid ? null : "true");
  });
  button.addEventListener("click", () => {
    if (isValid) void ctx.dispatch(ctx.props.action);
  });
  return button;
};

/** A labelled `<input>` (text, number, password) or `<textarea>`, two-way bound to `value`. */
export const TextFieldRenderer: DomComponentRenderer = (ctx) => {
  const doc = ctx.document;
  const id = ctx.uniqueId("input");
  const { variant } = ctx.props;
  const isNumber = variant === "number";
  const control =
    variant === "longText"
      ? el(doc, "textarea", { id, class: "a2ui-field__control", rows: 3 })
      : el(doc, "input", {
          id,
          class: "a2ui-field__control",
          type: (typeof variant === "string" && TEXT_TYPES[variant]) || "text",
          inputmode: isNumber ? "decimal" : undefined,
          step: isNumber ? "any" : undefined,
        });
  const messages = feedback(ctx, [control]);
  const matchPattern = patternCheck(
    ctx,
    ctx.surface.version === "v0.9" ? ctx.props.validationRegexp : undefined,
  );
  ctx.prop("value", (value) => {
    const isSame = isNumber
      ? asNumber(control.value) === asNumber(value)
      : control.value === coerceToString(value);
    if (!isSame) control.value = coerceToString(value);
    messages.setExtra(matchPattern(control.value));
  });
  ctx.prop("placeholder", (placeholder) =>
    setAttr(control, "placeholder", coerceToString(placeholder) || null),
  );
  control.addEventListener("input", () => {
    const value = isNumber ? (asNumber(control.value) ?? null) : control.value;
    ctx.write(ctx.props.value, value);
    messages.setExtra(matchPattern(control.value));
  });
  ctx.setAccessibilityTarget(control);
  return field(ctx, "textfield", [
    fieldLabel(ctx, "label", id),
    control,
    messages.element,
  ]);
};

/** A labelled checkbox, two-way bound to the boolean `value`. */
export const CheckBoxRenderer: DomComponentRenderer = (ctx) => {
  const id = ctx.uniqueId("input");
  const input = el(ctx.document, "input", {
    id,
    type: "checkbox",
    class: "a2ui-checkbox__input",
  });
  const text = el(ctx.document, "span");
  ctx.prop("label", (label) => setText(text, label));
  ctx.prop("value", (value) => {
    const isChecked = coerceDynamicBoolean(value);
    if (input.checked !== isChecked) input.checked = isChecked;
  });
  input.addEventListener("change", () =>
    ctx.write(ctx.props.value, input.checked),
  );
  const messages = feedback(ctx, [input]);
  ctx.setAccessibilityTarget(input);
  const label = el(
    ctx.document,
    "label",
    { class: "a2ui-checkbox__label", for: id },
    [input, text],
  );
  return field(ctx, "checkbox", [label, messages.element]);
};

/**
 * A `<fieldset>` of radios (`mutuallyExclusive`) or checkboxes
 * (`multipleSelection`), optionally styled as chips and filtered by label.
 * `value` is a string array in both modes.
 */
export const ChoicePickerRenderer: DomComponentRenderer = (ctx) => {
  const doc = ctx.document;
  const isMultiple = ctx.props.variant === "multipleSelection";
  const isChips = ctx.props.displayStyle === "chips";
  const groupName = ctx.uniqueId("choice");
  const options = Array.isArray(ctx.props.options)
    ? ctx.props.options.filter(isRecord)
    : [];
  const inputs: HTMLInputElement[] = [];
  const rows: HTMLLabelElement[] = [];
  const labels: string[] = [];
  let selected: string[] = [];
  let query = "";

  const applyFilter = () => {
    rows.forEach((row, i) => {
      row.hidden = query !== "" && !labels[i]?.toLowerCase().includes(query);
    });
  };

  options.forEach((option, i) => {
    const value = coerceToString(option.value);
    const input = el(doc, "input", {
      id: ctx.uniqueId(`option-${i}`),
      type: isMultiple ? "checkbox" : "radio",
      name: isMultiple ? undefined : groupName,
      value,
      class: "a2ui-choice__input",
    });
    const text = el(doc, "span", { class: "a2ui-choice__text" });
    input.addEventListener("change", () => {
      const others = selected.filter((item) => item !== value);
      const next = !isMultiple
        ? [value]
        : input.checked
          ? [...others, value]
          : others;
      selected = next;
      ctx.write(ctx.props.value, next);
    });
    inputs.push(input);
    rows.push(
      el(doc, "label", { class: "a2ui-choice__option", for: input.id }, [
        input,
        text,
      ]),
    );
    ctx.bind(option.label, (label) => {
      labels[i] = coerceToString(label);
      setText(text, labels[i]);
      applyFilter();
    });
  });

  ctx.prop("value", (value) => {
    selected = typeof value === "string" ? [value] : asStringArray(value);
    const chosen = new Set(selected);
    for (const input of inputs) {
      const isChecked = chosen.has(input.value);
      if (input.checked !== isChecked) input.checked = isChecked;
    }
  });

  let filter: HTMLInputElement | null = null;
  if (ctx.props.filterable === true) {
    const search = el(doc, "input", {
      type: "search",
      class: "a2ui-field__control a2ui-choice__filter",
      "aria-label": "Filter options",
      placeholder: "Filter options",
    });
    search.addEventListener("input", () => {
      query = search.value.trim().toLowerCase();
      applyFilter();
    });
    filter = search;
  }

  const messages = feedback(ctx, inputs);
  const variantClass = isChips ? " a2ui-choice--chips" : "";
  return el(
    doc,
    "fieldset",
    { class: `a2ui-field a2ui-choice${variantClass}` },
    [
      fieldLabel(ctx, "legend"),
      filter,
      el(doc, "div", { class: "a2ui-choice__options" }, rows),
      messages.element,
    ],
  );
};

/** A labelled range input with a visible value; v1.0 `steps` sets the step size. */
export const SliderRenderer: DomComponentRenderer = (ctx) => {
  const doc = ctx.document;
  const id = ctx.uniqueId("input");
  const input = el(doc, "input", {
    id,
    type: "range",
    class: "a2ui-slider__control",
  });
  const output = el(doc, "output", {
    for: id,
    class: "a2ui-slider__value",
    "aria-hidden": "true",
  });
  let min = 0;
  let max = 100;
  let value: number | undefined;
  const sync = () => {
    const { steps } = ctx.props;
    const step =
      typeof steps === "number" && steps >= 1 && max > min
        ? (max - min) / steps
        : undefined;
    setAttr(input, "min", min);
    setAttr(input, "max", max);
    setAttr(input, "step", step);
    const isSame = value === undefined || asNumber(input.value) === value;
    if (!isSame) input.value = String(value);
    setText(output, input.value);
  };
  ctx.prop("min", (next) => {
    min = asNumber(next) ?? 0;
    sync();
  });
  ctx.prop("max", (next) => {
    max = asNumber(next) ?? 100;
    sync();
  });
  ctx.prop("value", (next) => {
    value = asNumber(next);
    sync();
  });
  input.addEventListener("input", () => {
    value = Number(input.value);
    setText(output, input.value);
    ctx.write(ctx.props.value, value);
  });
  const messages = feedback(ctx, [input]);
  ctx.setAccessibilityTarget(input);
  const header = el(doc, "div", { class: "a2ui-slider__header" }, [
    fieldLabel(ctx, "label", id),
    output,
  ]);
  return field(ctx, "slider", [header, input, messages.element]);
};

/**
 * The part of an ISO 8601 value a `date`, `time` or `datetime-local` input
 * accepts. Seconds and zone designators are cut, never shifted.
 */
function toInputValue(value: string, type: DateTimeType) {
  if (value.includes("T")) {
    const [date = "", time = ""] = value.split("T");
    if (type === "date") return date.slice(0, 10);
    if (type === "time") return time.slice(0, 5);
    return `${date.slice(0, 10)}T${time.slice(0, 5)}`;
  }
  if (type === "date" && value.includes("-")) return value.slice(0, 10);
  if (type === "time" && value.includes(":")) return value.slice(0, 5);
  return "";
}

/** The ISO 8601 value of an input: `YYYY-MM-DD`, `HH:MM` or `YYYY-MM-DDTHH:MM:SS`. */
function fromInputValue(value: string, type: DateTimeType) {
  const needsSeconds = type === "datetime-local" && value.length === 16;
  return needsSeconds ? `${value}:00` : value;
}

/**
 * A labelled `date`, `time` or `datetime-local` input from `enableDate` /
 * `enableTime` (neither set means date). `value`, `min` and `max` are ISO 8601.
 */
export const DateTimeInputRenderer: DomComponentRenderer = (ctx) => {
  const id = ctx.uniqueId("input");
  const hasTime = ctx.props.enableTime === true;
  const hasDate = ctx.props.enableDate === true || !hasTime;
  const type: DateTimeType =
    hasDate && hasTime ? "datetime-local" : hasDate ? "date" : "time";
  const input = el(ctx.document, "input", {
    id,
    type,
    class: "a2ui-field__control",
  });
  for (const limit of ["min", "max"]) {
    ctx.prop(limit, (value) =>
      setAttr(input, limit, toInputValue(coerceToString(value), type) || null),
    );
  }
  ctx.prop("value", (value) => {
    const next = toInputValue(coerceToString(value), type);
    if (input.value !== next) input.value = next;
  });
  input.addEventListener("input", () =>
    ctx.write(ctx.props.value, fromInputValue(input.value, type)),
  );
  const messages = feedback(ctx, [input]);
  ctx.setAccessibilityTarget(input);
  return field(ctx, "datetime", [
    fieldLabel(ctx, "label", id),
    input,
    messages.element,
  ]);
};

/** The DOM renderers of the basic catalog's input components. */
export const inputComponents: DomCatalog = {
  Button: ButtonRenderer,
  TextField: TextFieldRenderer,
  CheckBox: CheckBoxRenderer,
  ChoicePicker: ChoicePickerRenderer,
  Slider: SliderRenderer,
  DateTimeInput: DateTimeInputRenderer,
};

const BORDER =
  "1px solid var(--a2ui-color-border,color-mix(in srgb,currentColor 60%,transparent))";
const FOCUS =
  "outline:2px solid var(--a2ui-color-primary,Highlight);outline-offset:2px";
const ON_PRIMARY =
  "background:var(--a2ui-color-primary,LinkText);color:var(--a2ui-color-on-primary,Canvas);border-color:transparent";

/** The CSS of the input components. Zero specificity; themed with `--a2ui-*` custom properties. */
export const inputStyles = `
:where(.a2ui-field){display:flex;flex-direction:column;gap:.25rem;min-inline-size:0;margin:0;padding:0;border:0;font-family:var(--a2ui-font-family,inherit);color:var(--a2ui-color-text,inherit)}
:where(.a2ui-field__label){padding:0;font-weight:600}
:where(.a2ui-field__control){box-sizing:border-box;inline-size:100%;min-block-size:2.75rem;padding:.5rem .75rem;font:inherit;color:inherit;background:var(--a2ui-color-surface,Canvas);border:${BORDER};border-radius:var(--a2ui-radius,.5rem)}
:where(textarea.a2ui-field__control){resize:vertical}
:where(.a2ui-field__control[aria-invalid=true]){border-color:var(--a2ui-color-error,#b3261e)}
:where(.a2ui-field__error){color:var(--a2ui-color-error,#b3261e);font-size:.875rem}
:where(.a2ui-field__error>span){display:block}
:where(.a2ui-button){display:inline-flex;align-items:center;justify-content:center;gap:.5rem;min-block-size:2.75rem;min-inline-size:2.75rem;padding:.5rem 1rem;font:inherit;color:inherit;background:var(--a2ui-color-surface,Canvas);border:${BORDER};border-radius:var(--a2ui-radius,.5rem);cursor:pointer}
:where(.a2ui-button--primary){${ON_PRIMARY}}
:where(.a2ui-button--borderless){background:transparent;border-color:transparent;color:var(--a2ui-color-primary,LinkText)}
:where(.a2ui-button[aria-disabled=true]){opacity:.6;cursor:not-allowed}
:where(.a2ui-button,.a2ui-field__control,.a2ui-checkbox__input,.a2ui-choice__input,.a2ui-slider__control):where(:focus-visible){${FOCUS}}
:where(.a2ui-checkbox__label,.a2ui-choice__option){position:relative;display:inline-flex;align-items:center;gap:.5rem;min-block-size:2.75rem;cursor:pointer}
:where(.a2ui-checkbox__input,.a2ui-choice__input){inline-size:1.25rem;block-size:1.25rem;margin:0;accent-color:var(--a2ui-color-primary,auto)}
:where(.a2ui-choice__options){display:flex;flex-direction:column;gap:.25rem}
:where(.a2ui-choice--chips .a2ui-choice__options){flex-direction:row;flex-wrap:wrap;gap:.5rem}
:where(.a2ui-choice--chips .a2ui-choice__input){position:absolute;opacity:0}
:where(.a2ui-choice--chips .a2ui-choice__text){display:inline-flex;align-items:center;min-block-size:2.75rem;padding:0 1rem;border:${BORDER};border-radius:999px}
:where(.a2ui-choice--chips .a2ui-choice__input:checked+.a2ui-choice__text){${ON_PRIMARY}}
:where(.a2ui-choice--chips .a2ui-choice__input:checked+.a2ui-choice__text)::before{content:"\\2713\\00a0";content:"\\2713\\00a0" / ""}
:where(.a2ui-choice--chips .a2ui-choice__input:focus-visible+.a2ui-choice__text){${FOCUS}}
:where(.a2ui-choice__option[hidden]){display:none}
:where(.a2ui-slider__header){display:flex;justify-content:space-between;gap:.5rem}
:where(.a2ui-slider__control){inline-size:100%;min-block-size:2.75rem;margin:0;accent-color:var(--a2ui-color-primary,auto)}
`;
