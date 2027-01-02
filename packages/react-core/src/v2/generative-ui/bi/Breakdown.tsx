import React, { useId, useState } from "react";
import type { z } from "zod";
import {
  CONTROL_BG,
  FONT_WEIGHT,
  backgroundColor,
  borderColor,
  formatFigure,
  textColor,
  textFont,
} from "@copilotkit/shared/generative-ui";
import type {
  breakdownPartSchema,
  breakdownSchema,
} from "@copilotkit/shared/generative-ui";
import {
  FRAME,
  MUTED,
  NUMERIC,
  numberAt,
  paletteAt,
  rowsOf,
  textAt,
} from "./parts";

type Part = z.output<typeof breakdownPartSchema>;

export type BreakdownProps = Partial<
  Omit<z.output<typeof breakdownSchema>, "items">
> & {
  items?: Part[];
  setItems?: (items: Part[]) => void;
};

/** A slider with a light track and a thumb in its part's colour. */
const RANGE_CSS = `
.a2ui-bi-range{-webkit-appearance:none;appearance:none;width:100%;height:6px;margin:8px 0 0;border-radius:9999px;cursor:pointer}
.a2ui-bi-range::-webkit-slider-thumb{-webkit-appearance:none;appearance:none;width:16px;height:16px;border-radius:9999px;background:currentColor;border:2px solid #fff;box-shadow:0 1px 3px rgba(0,0,0,.25)}
.a2ui-bi-range::-moz-range-thumb{width:14px;height:14px;border-radius:9999px;background:currentColor;border:2px solid #fff;box-shadow:0 1px 3px rgba(0,0,0,.25)}
.a2ui-bi-range:focus-visible{outline:2px solid var(--a2ui-color-focus,#0285ff);outline-offset:2px}
`;

/** An amount that has arrived. While the model streams the list, a part can be there before its number. */
function amountOf(part: Part | undefined, key: string) {
  return numberAt(part, key) ?? 0;
}

/** The smallest of `steps` times a power of ten that is at least `value`. */
function niceCeil(value: number, steps = [1, 2, 2.5, 5, 10]) {
  if (!(value > 0)) return 1;
  const power = 10 ** Math.floor(Math.log10(value));
  const scaled = value / power;
  return (steps.find((step) => scaled <= step) ?? 10) * power;
}

/**
 * The slider scale, shared by every part so the filled tracks compare like
 * bars. It starts at about twice the largest amount and only grows, so a
 * thumb never jumps while the user drags another one.
 */
function useScale(largest: number, max: number | undefined) {
  const [ceiling, setCeiling] = useState(0);
  if (largest > ceiling) setCeiling(niceCeil(largest * 2));
  const top = max !== undefined && max > 0 ? max : ceiling || 1;
  return { top, step: niceCeil(top / 100, [1, 2, 5, 10]) };
}

/**
 * A total and the parts it is made of, each in its own colour: a stacked bar
 * of how the total splits, then each part with its amount and share. The
 * user edits a part with its slider or by typing, and the total follows.
 * The share and the total are worked out here, never by the model.
 */
export function Breakdown(props: BreakdownProps) {
  const id = useId();
  const items = rowsOf(props.items);
  const labelKey = props.labelKey || "label";
  const amountKey = props.amountKey || "amount";
  const amounts = items.map((part) => amountOf(part, amountKey));
  const total = amounts.reduce((sum, amount) => sum + amount, 0);
  const largest = Math.max(0, ...amounts);
  const { top, step } = useScale(largest, props.max);
  const options = props.currency?.trim()
    ? { format: "currency" as const, currency: props.currency.trim() }
    : { unit: props.unit };
  const write = (value: number) => formatFigure(value, options);
  const editable = !props.readOnly && typeof props.setItems === "function";
  const setAmount = (index: number, amount: number) => {
    if (!editable || !Number.isFinite(amount)) return;
    props.setItems!(
      items.map((part, at) =>
        at === index ? { ...part, [amountKey]: Math.max(0, amount) } : part,
      ),
    );
  };
  return (
    <div data-bi="Breakdown" style={FRAME}>
      <style>{RANGE_CSS}</style>
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "baseline",
        }}
      >
        <span style={MUTED}>{props.totalLabel ?? "Total"}</span>
        <span
          data-bi-total=""
          style={{
            ...textFont("lg"),
            ...NUMERIC,
            fontWeight: FONT_WEIGHT.semibold,
            color: textColor("default"),
          }}
        >
          {write(total)}
        </span>
      </div>
      <div
        aria-hidden="true"
        style={{
          display: "flex",
          height: 10,
          borderRadius: 9999,
          overflow: "hidden",
          gap: 2,
        }}
      >
        {items.map((part, index) =>
          amounts[index] > 0 ? (
            <div
              key={index}
              style={{
                flex: `${amounts[index]} 0 0`,
                background: paletteAt(index),
              }}
            />
          ) : null,
        )}
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        {items.map((part, index) => {
          const amount = amounts[index];
          const share = total > 0 ? amount / total : 0;
          const inputId = `${id}-${index}`;
          return (
            <div key={index} data-bi-part={textAt(part, labelKey) || index}>
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                  ...textFont("sm"),
                }}
              >
                <span
                  aria-hidden="true"
                  style={{
                    width: 10,
                    height: 10,
                    borderRadius: 3,
                    flex: "none",
                    background: paletteAt(index),
                  }}
                />
                <label
                  htmlFor={inputId}
                  style={{ flex: 1, minWidth: 0, color: textColor("default") }}
                >
                  {textAt(part, labelKey)}
                </label>
                <span style={{ ...MUTED, ...NUMERIC }}>
                  {formatFigure(share, { format: "percent" })}
                </span>
                {editable ? (
                  <input
                    id={inputId}
                    type="number"
                    min={0}
                    step={step}
                    value={amount}
                    onChange={(event) =>
                      setAmount(index, Number(event.target.value))
                    }
                    style={{
                      width: 96,
                      font: "inherit",
                      ...NUMERIC,
                      textAlign: "end",
                      padding: "2px 6px",
                      borderRadius: 6,
                      border: `1px solid ${borderColor("default")}`,
                      background: CONTROL_BG,
                      color: textColor("default"),
                    }}
                  />
                ) : (
                  <span
                    id={inputId}
                    style={{ ...NUMERIC, color: textColor("default") }}
                  >
                    {write(amount)}
                  </span>
                )}
              </div>
              {editable ? (
                <input
                  type="range"
                  aria-label={textAt(part, labelKey)}
                  min={0}
                  max={top}
                  step={step}
                  value={Math.min(amount, top)}
                  onChange={(event) =>
                    setAmount(index, Number(event.target.value))
                  }
                  className="a2ui-bi-range"
                  style={{
                    // The filled part in the part's colour, the rest a light
                    // track; a native range paints the rest dark.
                    background: `linear-gradient(to right, ${paletteAt(index)} ${(Math.min(amount, top) / top) * 100}%, ${backgroundColor("surface-secondary")} ${(Math.min(amount, top) / top) * 100}%)`,
                    color: paletteAt(index),
                  }}
                />
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}
