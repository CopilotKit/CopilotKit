import React from "react";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { ActivityMessage } from "@ag-ui/core";
import { CopilotKitProvider } from "../../providers/CopilotKitProvider";
import { useRenderActivityMessage } from "../../hooks/use-render-activity-message";
import type { ReactActivityMessageRenderer } from "../../types/react-activity-message-renderer";
import { createGenerativeUI } from "../catalog";

const ui = createGenerativeUI({
  id: "app",
  components: {
    Text: {
      component: ({ text }: { text: string }) => <p>{text}</p>,
      props: z.object({ text: z.string() }),
    },
  },
});

/**
 * The activity of a plain A2UI agent. `StandardUIMiddleware` keeps it in the
 * messages next to the `standard-ui` activity that draws the same surface.
 */
const a2uiActivity: ActivityMessage = {
  id: "a2ui-1",
  role: "activity",
  activityType: "a2ui-surface",
  content: {
    a2ui_operations: [
      {
        version: "1.0",
        createSurface: { surfaceId: "s1", catalogId: "app", components: [] },
      },
    ],
  },
};

const wildcard: ReactActivityMessageRenderer<unknown> = {
  activityType: "*",
  content: z.unknown(),
  render: () => <div data-testid="wildcard-activity" />,
};

function ActivityProbe({ message }: { message: ActivityMessage }) {
  const { renderActivityMessage } = useRenderActivityMessage();
  return <div data-testid="slot">{renderActivityMessage(message)}</div>;
}

function renderActivity(
  renderers: ReactActivityMessageRenderer<unknown>[],
  withGenerativeUI = true,
) {
  render(
    <CopilotKitProvider
      renderActivityMessages={renderers}
      {...(withGenerativeUI ? { generativeUI: { ui } } : {})}
    >
      <ActivityProbe message={a2uiActivity} />
    </CopilotKitProvider>,
  );
}

describe("the a2ui-surface activity in the chat", () => {
  it("draws nothing, also with a wildcard renderer, when generative UI is on", () => {
    renderActivity([wildcard]);

    expect(screen.queryByTestId("wildcard-activity")).toBeNull();
    expect(screen.getByTestId("slot").textContent).toBe("");
  });

  it("still draws an app renderer for a2ui-surface", () => {
    const own: ReactActivityMessageRenderer<unknown> = {
      activityType: "a2ui-surface",
      content: z.unknown(),
      render: () => <div data-testid="own-a2ui" />,
    };

    renderActivity([wildcard, own]);

    expect(screen.getByTestId("own-a2ui")).toBeTruthy();
    expect(screen.queryByTestId("wildcard-activity")).toBeNull();
  });

  it("leaves it to the wildcard renderer when generative UI is off", () => {
    renderActivity([wildcard], false);

    expect(screen.getByTestId("wildcard-activity")).toBeTruthy();
  });
});
