import { useState } from "react";
import { AnimatedCard } from "@/components/animated-card";
import { motion, AnimatePresence } from "motion/react";

import { ToolCallStatus } from "@copilotkit/react-core/v2";
import type { ContactInfo as ContactInfoValues } from "@/lib/types";
import {
  cardDescriptionClassName,
  cardTitleClassName,
  fieldClassName,
  primaryButtonClassName,
} from "./styles";

interface ContactInfoProps {
  onSubmit: (name: string, email: string, phone: string) => void;
  status: ToolCallStatus;
  /**
   * What the person already sent for this tool call. The chat can remount the
   * card after it completes, so the form refills from here instead of
   * showing empty fields.
   */
  submitted?: ContactInfoValues;
}

export function ContactInfo({ onSubmit, status, submitted }: ContactInfoProps) {
  const [name, setName] = useState(submitted?.name ?? "");
  const [email, setEmail] = useState(submitted?.email ?? "");
  const [phone, setPhone] = useState(submitted?.phone ?? "");
  const [hasSubmitted, setHasSubmitted] = useState(false);
  const isSubmitted =
    hasSubmitted ||
    submitted !== undefined ||
    status === ToolCallStatus.Complete;

  const inputProps = (
    label: string,
    value: string,
    setter: (value: string) => void,
  ) => ({
    value,
    placeholder: label,
    "aria-label": label,
    className: fieldClassName,
    onChange: (e: React.ChangeEvent<HTMLInputElement>) =>
      setter(e.target.value),
    disabled: isSubmitted,
  });

  return (
    <AnimatedCard status={status}>
      <h3 className={cardTitleClassName}>Contact Information</h3>
      <p className={cardDescriptionClassName}>
        We need this information in order to process your order and contact you
        if there are any issues.
      </p>
      <hr className="my-2 border-[var(--ck-grey-300)]" />

      <input type="text" {...inputProps("Name", name, setName)} />
      <input type="email" {...inputProps("Email", email, setEmail)} />
      <input type="tel" {...inputProps("Phone", phone, setPhone)} />

      <AnimatePresence>
        {!isSubmitted && (
          <motion.button
            type="button"
            className={`${primaryButtonClassName} mt-2`}
            disabled={status !== ToolCallStatus.Executing}
            onClick={() => {
              setHasSubmitted(true);
              onSubmit(name, email, phone);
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
