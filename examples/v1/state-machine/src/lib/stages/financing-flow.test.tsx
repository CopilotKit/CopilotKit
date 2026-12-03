/** @vitest-environment jsdom */

import { act } from "react";
import type { ComponentType, ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { cars } from "../types/cars";
import type { Car } from "../types/cars";
import type { ContactInfo } from "../types/contact-info";
import type { FinancingInfo } from "../types/financing-info";
import type { CardInfo } from "../types/payment-info";
import type { Stage } from "./use-global-state";

type Tool = {
  name: string;
  description: string;
  available?: boolean;
  handler?: () => Promise<string>;
  render?: ComponentType<Record<string, unknown>>;
};

const sdk = vi.hoisted(() => ({
  registrations: [] as Tool[],
}));

vi.mock("@/components/animated-card", () => ({
  AnimatedCard: ({ children }: { children: ReactNode }) => (
    <section>{children}</section>
  ),
}));

vi.mock("@copilotkit/react-core/v2", () => ({
  ToolCallStatus: {
    Complete: "complete",
    Executing: "executing",
    InProgress: "inProgress",
  },
  useAgentContext: () => {},
  useFrontendTool: (tool: Tool) => sdk.registrations.push(tool),
  useHumanInTheLoop: (tool: Tool) => sdk.registrations.push(tool),
}));

const draft = vi.hoisted(() => ({
  stage: "sellFinancing" as Stage,
  selectedCar: null as Car | null,
  contactInfo: null as ContactInfo | null,
  cardInfo: null as CardInfo | null,
  financingInfo: null as FinancingInfo | null,
}));

vi.mock("@/lib/stages", () => ({
  useGlobalState: () => ({
    ...draft,
    orders: [],
    setStage: (stage: Stage) => (draft.stage = stage),
    setSelectedCar: (car: Car | null) => (draft.selectedCar = car),
    setContactInfo: (info: ContactInfo | null) => (draft.contactInfo = info),
    setCardInfo: (info: CardInfo | null) => (draft.cardInfo = info),
    setFinancingInfo: (info: FinancingInfo | null) =>
      (draft.financingInfo = info),
    setOrders: () => {},
  }),
}));

import { START_NEW_ORDER, handoffs } from "./handoffs";
import { useStageConfirmOrder } from "./use-stage-confirm-order";
import { useStageGetFinancingInfo } from "./use-stage-get-financing-info";
import { useStageGetPaymentInfo } from "./use-stage-get-payment-info";
import { useStageSellFinancing } from "./use-stage-sell-financing";

function Stages() {
  useStageSellFinancing();
  useStageGetFinancingInfo();
  useStageGetPaymentInfo();
  useStageConfirmOrder();
  return null;
}

let hookRoot: Root;
let cardRoot: Root;
let card: HTMLDivElement;

/** Registers the stages for the current draft and returns the tools offered. */
function offeredTools(): Map<string, Tool> {
  sdk.registrations = [];
  act(() => hookRoot.render(<Stages />));
  return new Map(
    sdk.registrations
      .filter((tool) => tool.available)
      .map((tool) => [tool.name, tool]),
  );
}

function renderCard(tool: Tool, respond: (result: string) => Promise<void>) {
  const Card = tool.render!;
  act(() =>
    cardRoot.render(
      <Card
        name={tool.name}
        toolCallId={`${tool.name}-call`}
        args={{}}
        status="executing"
        result={undefined}
        respond={respond}
      />,
    ),
  );
}

beforeEach(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  Object.assign(draft, {
    stage: "sellFinancing",
    selectedCar: cars[0],
    contactInfo: { name: "Ada", email: "ada@example.com", phone: "555-0100" },
    cardInfo: null,
    financingInfo: null,
  });
  hookRoot = createRoot(document.createElement("div"));
  card = document.createElement("div");
  document.body.append(card);
  cardRoot = createRoot(card);
});

afterEach(() => {
  act(() => cardRoot.unmount());
  act(() => hookRoot.unmount());
  card.remove();
});

test("the financing path reaches a confirmable order without starting over", async () => {
  // Choosing financing moves to the financing form and says which tool is next.
  let tools = offeredTools();
  expect(await tools.get("selectFinancing")?.handler?.()).toBe(
    handoffs.financingSelected,
  );
  expect(handoffs.financingSelected).toContain("'getFinancingInformation'");
  expect(draft.stage).toBe("getFinancingInfo");

  // Submitting the form moves to confirmation and points at confirmOrder.
  tools = offeredTools();
  const respond = vi.fn().mockResolvedValue(undefined);
  renderCard(tools.get("getFinancingInformation")!, respond);
  const submit = Array.from(card.querySelectorAll("button")).find(
    (button) => button.textContent === "Submit",
  );
  await act(async () => submit?.click());

  expect(draft.stage).toBe("confirmOrder");
  expect(draft.financingInfo).toEqual({
    creditScore: "700-749",
    loanTerm: "60",
  });
  expect(respond).toHaveBeenCalledExactlyOnceWith(
    handoffs.financingInfoSubmitted,
  );
  expect(handoffs.financingInfoSubmitted).toContain("'confirmOrder'");

  // At confirmation, the reset tool is offered only for after this order.
  tools = offeredTools();
  expect([...tools.keys()].sort()).toEqual(["confirmOrder", START_NEW_ORDER]);
  expect(tools.get(START_NEW_ORDER)?.description).toMatch(
    /Only call this after the user has confirmed or cancelled their order/,
  );

  // And the order the agent confirms is complete, with financing on it.
  renderCard(tools.get("confirmOrder")!, vi.fn());
  expect(card.textContent).toContain("60 months");
  expect(card.textContent).toContain("Confirm Order");
});

test("the card path points at confirmOrder too", async () => {
  let tools = offeredTools();
  expect(await tools.get("selectNoFinancing")?.handler?.()).toBe(
    handoffs.financingDeclined,
  );
  expect(handoffs.financingDeclined).toContain("'getPaymentInformation'");
  expect(draft.stage).toBe("getPaymentInfo");

  tools = offeredTools();
  expect([...tools.keys()]).toEqual(["getPaymentInformation"]);
  expect(handoffs.paymentInfoSubmitted).toContain("'confirmOrder'");
});

test("no hand-off reads as a cue to start over", () => {
  for (const [key, text] of Object.entries(handoffs)) {
    expect(text, key).not.toMatch(/next ?state/i);
    if (key !== "orderConfirmed" && key !== "orderCancelled") {
      expect(text, key).not.toContain(START_NEW_ORDER);
    }
  }
});
