import React from "react";
import type { z } from "zod";
import {
  FONT_WEIGHT,
  formatFigure,
  formatShort,
  isFigure,
  parseDay,
  textColor,
  textFont,
  titleFont,
} from "@copilotkit/shared/generative-ui";
import type { goalProgressSchema } from "@copilotkit/shared/generative-ui";
import type { Tone } from "@copilotkit/shared/generative-ui";
import {
  FRAME,
  MUTED,
  NUMERIC,
  SMALL_MUTED,
  Track,
  figureOptions,
  toneBackground,
  toneText,
} from "./parts";

export type GoalProgressProps = Partial<z.output<typeof goalProgressSchema>>;

const DAY = 24 * 60 * 60 * 1000;

/** The number of a calendar day, the same whatever daylight saving does. */
function dayNumber(date: Date) {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY;
}

/**
 * Where a goal stands: the share of the target reached and, given the
 * period, how much of it has passed, where the figure would end at this
 * pace, and whether that meets the target. Worked out here, never by the
 * model.
 */
export function goalFigures(props: GoalProgressProps) {
  const value = isFigure(props.value) ? props.value : undefined;
  // Zero is a target (no incidents), and so is a negative one; both are
  // shown and compared with. Only a positive target gives a share: a share
  // of zero or of a negative figure has no meaning, so no bar fills.
  const target = isFigure(props.target) ? props.target : undefined;
  const share =
    value !== undefined && target !== undefined && target > 0
      ? value / target
      : undefined;
  const start = parseDay(props.start);
  const end = parseDay(props.end);
  const asOf = parseDay(props.asOf) ?? new Date();
  let elapsed: number | undefined;
  // A period of one day counts too: it is over at the end of that day.
  if (start && end && dayNumber(end) >= dayNumber(start)) {
    // Both ends count: 1 Oct to 31 Dec is 92 days, and on 1 Oct one has passed.
    const days = dayNumber(end) - dayNumber(start) + 1;
    const passed = dayNumber(asOf) - dayNumber(start) + 1;
    elapsed = Math.max(0, Math.min(1, passed / days));
  }
  const projected =
    value !== undefined && elapsed !== undefined && elapsed > 0 && elapsed < 1
      ? value / elapsed
      : undefined;
  const up = props.goodWhen !== "down";
  let status: { text: string; tone: Tone } | undefined;
  if (target !== undefined && value !== undefined) {
    if (up && value >= target)
      status = { text: "Target reached", tone: "positive" };
    else if (!up && value > target)
      status = { text: "Over target", tone: "negative" };
    else if (projected !== undefined) {
      const onPace = up ? projected >= target : projected <= target;
      status = onPace
        ? { text: "On pace", tone: "positive" }
        : { text: up ? "Behind pace" : "Over pace", tone: "negative" };
    } else if (elapsed === 1) {
      status = up
        ? { text: "Target missed", tone: "negative" }
        : { text: "Within target", tone: "positive" };
    }
  }
  return { value, target, share, elapsed, projected, status };
}

/**
 * A figure against its target: the progress bar, the share reached, a mark
 * where the figure should be by now, and whether it is on pace to reach the
 * target by the end of the period.
 */
export function GoalProgress(props: GoalProgressProps) {
  const options = figureOptions(props);
  const goal = goalFigures(props);
  const barColor = goal.status
    ? toneText(goal.status.tone)
    : "var(--a2ui-chart-2, #2f6fd1)";
  return (
    <div data-bi="GoalProgress" style={{ ...FRAME, gap: 8 }}>
      <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
        <span style={MUTED}>{props.label}</span>
        {goal.status ? (
          <span
            data-bi-status={goal.status.tone}
            style={{
              padding: "1px 8px",
              borderRadius: 9999,
              ...textFont("xs"),
              fontWeight: FONT_WEIGHT.medium,
              color: toneText(goal.status.tone),
              background: toneBackground(goal.status.tone),
            }}
          >
            {goal.status.text}
          </span>
        ) : null}
      </div>
      <div
        style={{
          display: "flex",
          alignItems: "baseline",
          gap: 8,
          flexWrap: "wrap",
        }}
      >
        <span
          data-bi-value=""
          title={formatFigure(goal.value, options)}
          style={{
            ...titleFont("xl"),
            ...NUMERIC,
            fontWeight: FONT_WEIGHT.semibold,
            color: textColor("default"),
          }}
        >
          {formatShort(goal.value, options)}
        </span>
        <span style={{ ...MUTED, ...NUMERIC }}>
          of {formatShort(goal.target, options)}
          {goal.share !== undefined ? (
            <span data-bi-share="">
              {" · "}
              {formatFigure(goal.share, { format: "percent" })}
            </span>
          ) : null}
        </span>
      </div>
      <div style={{ position: "relative" }}>
        <Track
          share={Math.min(goal.share ?? 0, 1)}
          color={barColor}
          height={10}
        />
        {goal.elapsed !== undefined && goal.elapsed < 1 ? (
          <div
            aria-hidden="true"
            title="Where it should be by now"
            style={{
              position: "absolute",
              top: -3,
              bottom: -3,
              left: `${goal.elapsed * 100}%`,
              width: 2,
              background: textColor("default"),
            }}
          />
        ) : null}
      </div>
      {goal.projected !== undefined ? (
        <div data-bi-projected="" style={{ ...SMALL_MUTED, ...NUMERIC }}>
          {formatFigure(goal.elapsed, { format: "percent" })} of the period
          passed · at this pace it ends at{" "}
          {formatShort(goal.projected, options)}
        </div>
      ) : null}
      {props.caption?.trim() ? (
        <div style={MUTED}>{props.caption.trim()}</div>
      ) : null}
    </div>
  );
}
