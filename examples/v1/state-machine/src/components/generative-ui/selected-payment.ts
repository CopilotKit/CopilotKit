import type {
  Car,
  CardInfo,
  ContactInfo,
  FinancingInfo,
  Order,
} from "@/lib/types";

type SelectedPayment =
  | { paymentType: "card"; cardInfo: CardInfo }
  | { paymentType: "financing"; financingInfo: FinancingInfo };

type ConfirmableOrder = Pick<Order, "car" | "contactInfo"> & SelectedPayment;

/** Select the payment fields included in an order confirmation. */
export function selectPaymentDetails(
  cardInfo: CardInfo | null,
  financingInfo: FinancingInfo | null,
): SelectedPayment | null {
  if (cardInfo) return { paymentType: "card", cardInfo };
  if (financingInfo) return { paymentType: "financing", financingInfo };
  return null;
}

interface OrderDraft {
  car: Car | null;
  contactInfo: ContactInfo | null;
  cardInfo: CardInfo | null;
  financingInfo: FinancingInfo | null;
}

/** Build a valid confirmation payload when every required order field exists. */
export function createOrderConfirmation({
  car,
  contactInfo,
  cardInfo,
  financingInfo,
}: OrderDraft): ConfirmableOrder | null {
  const payment = selectPaymentDetails(cardInfo, financingInfo);
  if (!car || !contactInfo || !payment) return null;

  return { car, contactInfo, ...payment };
}

/** What a draft still needs before `createOrderConfirmation` can build an order. */
export function missingOrderDetails({
  car,
  contactInfo,
  cardInfo,
  financingInfo,
}: OrderDraft): string[] {
  const missing: string[] = [];
  if (!contactInfo) missing.push("contact details");
  if (!car) missing.push("a car");
  if (!selectPaymentDetails(cardInfo, financingInfo)) {
    missing.push("a payment method");
  }
  return missing;
}

/** "a", "a and b", "a, b and c". */
export function listOf(items: string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}
