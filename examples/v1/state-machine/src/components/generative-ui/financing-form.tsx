import { useState } from "react";
import { AnimatedCard } from "@/components/animated-card";
import { motion, AnimatePresence } from "motion/react";
import { ToolCallStatus } from "@copilotkit/react-core/v2";
import type { FinancingInfo } from "@/lib/types";
import {
  cardDescriptionClassName,
  cardTitleClassName,
  fieldClassName,
  primaryButtonClassName,
} from "./styles";

interface FinancingFormProps {
  onSubmit: (creditScore: string, loanTerm: string) => void;
  status: ToolCallStatus;
  /** What the person already sent for this tool call, if the card remounts. */
  submitted?: FinancingInfo;
}

export function FinancingForm({
  onSubmit,
  status,
  submitted,
}: FinancingFormProps) {
  const [creditScore, setCreditScore] = useState(
    submitted?.creditScore ?? "700-749",
  );
  const [loanTerm, setLoanTerm] = useState(submitted?.loanTerm ?? "60");
  const [hasSubmitted, setHasSubmitted] = useState(false);
  const isSubmitted =
    hasSubmitted ||
    submitted !== undefined ||
    status === ToolCallStatus.Complete;

  const selectProps = (
    label: string,
    value: string,
    setter: (value: string) => void,
  ) => ({
    value,
    "aria-label": label,
    className: fieldClassName,
    onChange: (e: React.ChangeEvent<HTMLSelectElement>) =>
      setter(e.target.value),
    disabled: isSubmitted,
  });

  return (
    <AnimatedCard status={status}>
      <h3 className={cardTitleClassName}>Financing Information</h3>
      <p className={cardDescriptionClassName}>
        Please provide your financial information to process your financing
        application.
      </p>
      <hr className="my-2 border-[var(--ck-grey-300)]" />

      <select {...selectProps("Credit score", creditScore, setCreditScore)}>
        <option value="750+">Excellent (750+)</option>
        <option value="700-749">Good (700-749)</option>
        <option value="650-699">Fair (650-699)</option>
        <option value="600-649">Poor (600-649)</option>
        <option value="<600">Very Poor (below 600)</option>
      </select>

      <select {...selectProps("Loan term", loanTerm, setLoanTerm)}>
        <option value="36">36 Months</option>
        <option value="48">48 Months</option>
        <option value="60">60 Months</option>
        <option value="72">72 Months</option>
      </select>

      <AnimatePresence>
        {!isSubmitted && (
          <motion.button
            type="button"
            className={`${primaryButtonClassName} mt-2`}
            disabled={status !== ToolCallStatus.Executing}
            onClick={() => {
              setHasSubmitted(true);
              onSubmit(creditScore, loanTerm);
            }}
            exit={{ opacity: 0, scale: 0, height: 0, margin: 0, padding: 0 }}
            transition={{ duration: 0.3 }}
          >
            Submit
          </motion.button>
        )}
      </AnimatePresence>
    </AnimatedCard>
  );
}
