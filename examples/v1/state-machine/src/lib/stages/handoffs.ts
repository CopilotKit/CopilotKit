import { listOf } from "@/components/generative-ui/selected-payment";

/**
 * The tool that clears the order and starts again from the contact details.
 * It used to be called "nextState" ("Proceed to next state"), and the stages
 * told the agent they were "moving to the next state", so after the financing
 * form the agent called it and wiped the order it had just collected.
 */
export const START_NEW_ORDER = "startNewOrder";

export const START_NEW_ORDER_DESCRIPTION =
  "Clear the current order and start a new one from the contact details. Only call this after the user has confirmed or cancelled their order and asked to place another one. Never call it to continue the current order.";

/**
 * What each stage tells the agent when the person finishes its card or the
 * agent's choice lands. Each names the action that comes next, never "the
 * next state", which the agent has read as a cue to start over.
 */
export const handoffs = {
  contactInfoSubmitted: "User has submitted their contact information.",
  carSelected:
    "User has selected a car; you can see it in your context. Now offer them financing, as the current instructions describe.",
  carRejected:
    "User wants to select a different car, please stay in this state and help them select a different car",
  financingSelected:
    "Financing selected. Next, call the 'getFinancingInformation' action.",
  financingDeclined:
    "Financing declined. Next, call the 'getPaymentInformation' action.",
  financingInfoSubmitted:
    "User has submitted their financing information. Next, call the 'confirmOrder' action to show the order summary.",
  paymentInfoSubmitted:
    "User has submitted their payment information. Next, call the 'confirmOrder' action to show the order summary.",
  orderConfirmed: `User confirmed their order. Ask them if they would like to place another order; if they do, call the '${START_NEW_ORDER}' action.`,
  orderCancelled: `User cancelled their order. Ask them whether they'd like to start over with a new order or continue with this one. If they want to start over, call the '${START_NEW_ORDER}' action; if they want to continue, call the 'confirmOrder' action.`,
} as const;

/**
 * The answer to a confirmOrder call made before the order was complete. The
 * tools that collect the missing details belong to earlier stages and are gone
 * by now, so the way forward is a new order.
 */
export function noOrderToConfirm(missing: string[]): string {
  const gap = missing.length > 0 ? `: it still needs ${listOf(missing)}` : "";
  return `There is no order to confirm${gap}. Do not call the 'confirmOrder' action again for this order. Tell the user what is missing and offer to start a new order; if they agree, call the '${START_NEW_ORDER}' action.`;
}
