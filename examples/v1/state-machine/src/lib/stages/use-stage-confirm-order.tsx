import { useGlobalState } from "@/lib/stages";
import type { Order } from "@/lib/types";
import { ConfirmOrder } from "@/components/generative-ui/confirm-order";
import {
  createOrderConfirmation,
  missingOrderDetails,
} from "@/components/generative-ui/selected-payment";
import { RestartIcon, ToolRow } from "@/components/generative-ui/tool-row";
import {
  START_NEW_ORDER,
  START_NEW_ORDER_DESCRIPTION,
  handoffs,
  noOrderToConfirm,
} from "@/lib/stages/handoffs";

import {
  ToolCallStatus,
  useFrontendTool,
  useHumanInTheLoop,
} from "@copilotkit/react-core/v2";
import { useRef } from "react";
import { z } from "zod";

/** Copy an order so later draft edits cannot change its confirmation card. */
function snapshotOrder(order: Order): Order {
  return {
    ...order,
    car: {
      ...order.car,
      image: order.car.image ? { ...order.car.image } : undefined,
    },
    contactInfo: { ...order.contactInfo },
    cardInfo: order.cardInfo ? { ...order.cardInfo } : undefined,
    financingInfo: order.financingInfo ? { ...order.financingInfo } : undefined,
  };
}

/**
  useStageConfirmOrder is a hook that will add this stage to the state machine. It is responsible for:
  - Confirming the order of the user.
  - Storing the order in the global state.
  - Offering startNewOrder, which goes back to getContactInfo once the order is confirmed or cancelled.
*/
export function useStageConfirmOrder() {
  const {
    setOrders,
    stage,
    setStage,
    setSelectedCar,
    setContactInfo,
    setCardInfo,
    setFinancingInfo,
    selectedCar,
    contactInfo,
    cardInfo,
    financingInfo,
  } = useGlobalState();
  const orderSnapshots = useRef(new Map<string, Order>());
  const missingSnapshots = useRef(new Map<string, string[]>());
  const draft = { car: selectedCar, contactInfo, cardInfo, financingInfo };
  const currentOrder = createOrderConfirmation(draft);
  const currentGaps = missingOrderDetails(draft);

  // Offer the agent a way to start over once this order is confirmed or
  // cancelled. It clears the draft, so its name and description say only that.
  useFrontendTool(
    {
      name: START_NEW_ORDER,
      description: START_NEW_ORDER_DESCRIPTION,
      available: stage === "confirmOrder",
      parameters: z.object({}),
      handler: async () => {
        setSelectedCar(null);
        setContactInfo(null);
        setCardInfo(null);
        setFinancingInfo(null);
        setStage("getContactInfo");
        return "Started a new order";
      },
      render: ({ status, result }) => (
        <ToolRow
          status={status}
          result={result}
          running="Starting a new order…"
          done="Started a new order"
          icon={<RestartIcon />}
        />
      ),
    },
    [stage],
  );

  // Render the ConfirmOrder component and wait for the user's response.
  useHumanInTheLoop(
    {
      name: "confirmOrder",
      description: "Confirm the order of the user",
      available: stage === "confirmOrder",
      parameters: z.object({}),
      render: ({ status, respond, toolCallId }) => {
        let order = orderSnapshots.current.get(toolCallId) ?? null;
        let missing = missingSnapshots.current.get(toolCallId);
        if (!order && !missing) {
          if (currentOrder) {
            order = snapshotOrder(currentOrder);
            orderSnapshots.current.set(toolCallId, order);
          } else {
            missing = currentGaps;
            // Keep what this call was answered with, so a draft completed
            // later never shows up as an order under it.
            if (status !== ToolCallStatus.InProgress) {
              missingSnapshots.current.set(toolCallId, missing);
            }
          }
        }

        return (
          <ConfirmOrder
            order={order}
            missing={missing}
            status={status}
            onNoOrder={
              respond
                ? () => respond(noOrderToConfirm(missing ?? []))
                : undefined
            }
            onConfirm={async (confirmedOrder: Order) => {
              if (!respond) return;

              // Let the agent know that the user has confirmed their order.
              await respond(handoffs.orderConfirmed);

              // Commit the order only after the response succeeds.
              setOrders((prevOrders) => [...prevOrders, confirmedOrder]);
            }}
            onCancel={async () => {
              if (!respond) return;

              // Let the agent know that the user has cancelled their order.
              await respond(handoffs.orderCancelled);
            }}
          />
        );
      },
    },
    [stage],
  );
}
