import { useState } from "react";
import { motion } from "motion/react";
import { cn } from "@/lib/utils/cn";
import { availableCardInfo } from "@/lib/types";
import type { CardInfo } from "@/lib/types";
import { ToolCallStatus } from "@copilotkit/react-core/v2";

interface PaymentCardsProps {
  onSubmit: (cardInfo: CardInfo) => void;
  status: ToolCallStatus;
  /** Name on the card the person already chose, if the card list remounts. */
  selected?: string;
}

export function PaymentCards({
  onSubmit,
  status,
  selected,
}: PaymentCardsProps) {
  const [selectedCard, setSelectedCard] = useState<string | null>(
    selected ?? null,
  );

  const handleCardSelect = (cardInfo: CardInfo) => {
    if (status !== ToolCallStatus.Executing) return;

    setSelectedCard(cardInfo.name);
    onSubmit(cardInfo);
  };

  const renderCard = (cardInfo: CardInfo, index: number) => (
    <motion.div
      key={cardInfo.name}
      initial={{ opacity: 0, y: 20 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.5, delay: index * 0.1 }}
      className="flex-shrink-0"
    >
      <CreditCard
        cardInfo={cardInfo}
        onClick={() => handleCardSelect(cardInfo)}
        isAnySelected={selectedCard !== null}
        disabled={status !== ToolCallStatus.Executing}
      />
    </motion.div>
  );

  return (
    <div className="w-full">
      {!selectedCard && (
        <h3 className="text-sm font-medium text-[var(--ck-text-primary)]">
          Your payment methods
        </h3>
      )}
      <div className="flex w-full min-w-0 flex-row gap-3 overflow-x-auto pt-2 pb-3">
        {availableCardInfo
          .filter(
            (cardInfo) =>
              selectedCard === null || selectedCard === cardInfo.name,
          )
          .map(renderCard)}
      </div>
    </div>
  );
}

// Separate component for credit card display
const CreditCard = ({
  cardInfo,
  onClick,
  isAnySelected,
  disabled,
}: {
  cardInfo: CardInfo;
  onClick: () => void;
  isAnySelected: boolean;
  disabled: boolean;
}) => {
  const cardClassName = cn(
    "relative flex h-[168px] w-[272px] flex-col justify-between overflow-hidden rounded-xl p-5 text-left text-white transition-all duration-300",
    !isAnySelected && !disabled
      ? "cursor-pointer hover:-translate-y-1 hover:shadow-[var(--ck-elevation-lg)]"
      : "cursor-not-allowed",
  );
  const lastFour = cardInfo?.cardNumber?.slice(-4);

  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={`Pay with ${cardInfo.type} ending in ${lastFour}, ${cardInfo.name}`}
      className={cardClassName}
      style={{
        background: "linear-gradient(135deg, #010507 0%, #45454d 100%)",
      }}
    >
      {/* Card Header */}
      <div className="flex items-center justify-between">
        <div className="text-sm font-semibold">{cardInfo.name}</div>
        <div
          aria-hidden="true"
          className="h-6 w-8 rounded-[4px] bg-gradient-to-br from-white/60 to-white/20"
        />
      </div>

      {/* Card Number */}
      <div className="font-mono text-lg tracking-wider">
        •••• •••• •••• {lastFour}
      </div>

      {/* Card Footer */}
      <div className="flex items-end justify-between text-sm">
        <div>
          <div className="text-[10px] tracking-wide text-white/75">
            VALID THRU
          </div>
          <div className="font-mono">{cardInfo.cardExpiration}</div>
        </div>
        <div className="text-right">
          <div className="text-[10px] tracking-wide text-white/75">TYPE</div>
          <div>{cardInfo.type}</div>
        </div>
      </div>
    </button>
  );
};
