import React, { useEffect, useRef, useState } from "react";
import { AnimatedCard } from "@/components/animated-card";
import { submitOnce } from "@/lib/single-submit";
import type { Order } from "@/lib/types";

import { ToolCallStatus } from "@copilotkit/react-core/v2";
import { listOf } from "./selected-payment";
import {
  cardTitleClassName,
  primaryButtonClassName,
  secondaryButtonClassName,
} from "./styles";

interface ConfirmOrderProps {
  /** The order to confirm, or null when the draft is incomplete. */
  order: Order | null;
  /** What an incomplete draft still needs, e.g. ["a car"]. Read when order is null. */
  missing?: string[];
  onConfirm: (order: Order) => Promise<void> | void;
  onCancel: () => Promise<void> | void;
  /**
   * Answers the call when there is no order to confirm, so the agent can go
   * on instead of waiting for buttons that never appear.
   */
  onNoOrder?: () => Promise<void> | void;
  status: ToolCallStatus;
}

export const ConfirmOrder = ({
  order,
  missing = [],
  onConfirm,
  onCancel,
  onNoOrder,
  status,
}: ConfirmOrderProps) => {
  if (!order) {
    return <NoOrder missing={missing} status={status} onNoOrder={onNoOrder} />;
  }

  return (
    <AnimatedCard className="max-w-[500px]" status={status}>
      <h3 className={`${cardTitleClassName} mb-2`}>Order Summary</h3>

      <div className="space-y-3">
        <div className="flex items-center justify-between gap-4 border-b border-[var(--ck-grey-300)] pb-2 text-sm">
          <span className="text-[var(--ck-text-secondary)]">Vehicle</span>
          <span className="text-right font-medium text-[var(--ck-text-primary)]">
            {order.car.year} {order.car.make} {order.car.model}
          </span>
        </div>

        <div className="flex items-center justify-between gap-4 border-b border-[var(--ck-grey-300)] pb-2 text-sm">
          <span className="text-[var(--ck-text-secondary)]">Price</span>
          <span className="text-right font-medium text-[var(--ck-text-primary)]">
            ${order.car.price?.toLocaleString()}
          </span>
        </div>

        <div className="flex items-center justify-between gap-4 border-b border-[var(--ck-grey-300)] pb-2 text-sm">
          <span className="text-[var(--ck-text-secondary)]">Customer</span>
          <span className="text-right font-medium text-[var(--ck-text-primary)]">
            {order.contactInfo.name}
          </span>
        </div>

        {order.paymentType === "card" && order.cardInfo && (
          <div className="flex items-center justify-between gap-4 border-b border-[var(--ck-grey-300)] pb-2 text-sm">
            <span className="text-[var(--ck-text-secondary)]">Payment</span>
            <span className="text-right font-medium text-[var(--ck-text-primary)]">
              {order.cardInfo.type} ****{order.cardInfo.cardNumber.slice(-4)}
            </span>
          </div>
        )}

        {order.paymentType === "financing" && order.financingInfo && (
          <div className="flex items-center justify-between gap-4 text-sm">
            <span className="text-[var(--ck-text-secondary)]">Financing</span>
            <span className="text-right font-medium text-[var(--ck-text-primary)]">
              {order.financingInfo.loanTerm} months
            </span>
          </div>
        )}
      </div>

      {status === ToolCallStatus.Executing && (
        <ActionButtons onConfirm={() => onConfirm(order)} onCancel={onCancel} />
      )}
    </AnimatedCard>
  );
};

/**
 * The card for a confirmOrder call made before the order was complete. It
 * says what is missing and answers the call once, while it waits for an
 * answer, so the run is not left waiting on a card with no buttons.
 */
function NoOrder({
  missing,
  status,
  onNoOrder,
}: {
  missing: string[];
  status: ToolCallStatus;
  onNoOrder?: () => Promise<void> | void;
}) {
  const answered = useRef(false);

  useEffect(() => {
    if (status !== ToolCallStatus.Executing || !onNoOrder || answered.current) {
      return;
    }
    answered.current = true;
    Promise.resolve()
      .then(onNoOrder)
      .catch((error: unknown) => {
        console.error("Couldn't answer the confirmOrder call:", error);
      });
  }, [status, onNoOrder]);

  return (
    <AnimatedCard className="max-w-[500px]" status={status}>
      <h3 className={`${cardTitleClassName} mb-2`}>Order Summary</h3>
      <p className="text-sm text-[var(--ck-text-secondary)]">
        Nothing to confirm yet.
        {missing.length > 0 && <> The order still needs {listOf(missing)}.</>}
      </p>
    </AnimatedCard>
  );
}

const ActionButtons = ({
  onConfirm,
  onCancel,
}: {
  onConfirm: () => Promise<void> | void;
  onCancel: () => Promise<void> | void;
}) => {
  const pendingSubmission = useRef(false);
  const [isPending, setIsPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const submit = async (action: () => Promise<void> | void) => {
    setFailed(false);
    await submitOnce({
      pending: pendingSubmission,
      action,
      onPendingChange: setIsPending,
      onError: (error) => {
        console.error("Couldn't send the order response:", error);
        setFailed(true);
      },
    });
  };

  return (
    <div className="mt-4 space-y-2" aria-busy={isPending}>
      <div className="flex justify-end gap-2">
        <button
          type="button"
          disabled={isPending}
          onClick={async () => submit(onCancel)}
          className={`${secondaryButtonClassName} w-full`}
        >
          Cancel
        </button>
        <button
          type="button"
          disabled={isPending}
          onClick={async () => submit(onConfirm)}
          className={`${primaryButtonClassName} w-full`}
        >
          Confirm Order
        </button>
      </div>
      {isPending && (
        <p role="status" className="sr-only">
          Sending response.
        </p>
      )}
      {failed && (
        <p role="alert" className="text-sm text-red-700">
          Couldn&apos;t send your answer. Try again.
        </p>
      )}
    </div>
  );
};
