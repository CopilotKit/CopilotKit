import React, { useCallback, useEffect } from "react";
import type { ActivityMessage } from "@ag-ui/core";
import { useInterrupt } from "../hooks/use-interrupt";
import { useRenderActivityMessage } from "../hooks/use-render-activity-message";
import type { InterruptResolveFn } from "../types/interrupt";
import {
  A2UI_SURFACE_ACTIVITY_TYPE,
  A2UIActionResumeContext,
  getA2UIInterruptSurfaces,
  toInterruptPayload,
} from "./interrupt-surfaces";
import type { A2UIInterruptSurface } from "./interrupt-surfaces";
import type { A2UIUserAction } from "./A2UIMessageRenderer";

type A2UIInterruptCardsProps = {
  surfaces: A2UIInterruptSurface[];
  resolve: InterruptResolveFn;
};

/** Renders one interrupt's card and answers that interrupt with its actions. */
function A2UIInterruptCard({
  surface: { interruptId, content, responseSchema },
  resolve,
}: {
  surface: A2UIInterruptSurface;
  resolve: InterruptResolveFn;
}) {
  const { renderActivityMessage } = useRenderActivityMessage();
  const resume = useCallback(
    async (action: A2UIUserAction | undefined) => {
      await resolve(toInterruptPayload(action, responseSchema), interruptId);
    },
    [resolve, interruptId, responseSchema],
  );
  const message: ActivityMessage = {
    id: `a2ui-interrupt-${interruptId ?? "legacy"}`,
    role: "activity",
    activityType: A2UI_SURFACE_ACTIVITY_TYPE,
    content,
  };

  return (
    <A2UIActionResumeContext.Provider value={resume}>
      {renderActivityMessage(message)}
    </A2UIActionResumeContext.Provider>
  );
}

/** Renders a card for each A2UI interrupt in the pending batch. */
function A2UIInterruptCards({ surfaces, resolve }: A2UIInterruptCardsProps) {
  return (
    <>
      {surfaces.map((surface) => (
        <A2UIInterruptCard
          key={surface.interruptId ?? "legacy"}
          surface={surface}
          resolve={resolve}
        />
      ))}
    </>
  );
}

/**
 * Watches the chat's agent for interrupts that carry `a2ui_operations` and
 * reports the cards to show, or `null` when there are none.
 *
 * Renders nothing itself. The chat places the element, so that an interrupt UI
 * from the application's own `useInterrupt` can take precedence.
 */
export function A2UIInterruptHost({
  onElementChange,
}: {
  onElementChange: (element: React.ReactElement | null) => void;
}): null {
  const element = useInterrupt({
    renderInChat: false,
    render: ({ event, interrupts, resolve }) => (
      <A2UIInterruptCards
        surfaces={getA2UIInterruptSurfaces(interrupts, event)}
        resolve={resolve}
      />
    ),
  }) as React.ReactElement<A2UIInterruptCardsProps> | null;
  const cards = element && element.props.surfaces.length > 0 ? element : null;

  useEffect(() => {
    onElementChange(cards);
    return () => onElementChange(null);
  }, [cards, onElementChange]);

  return null;
}
