import { cn } from "@/lib/utils/cn";
import type { ToolCallStatus } from "@copilotkit/react-core/v2";
import { AnimatePresence } from "motion/react";
import * as motion from "motion/react-client";

interface AnimatedCardProps {
  children: React.ReactNode;
  status: ToolCallStatus;
  className?: string;
}

export function AnimatedCard({ children, className }: AnimatedCardProps) {
  const divStyles = cn(
    "my-1 flex w-full max-w-md flex-col gap-2 rounded-[var(--ck-radius-card)] bg-white p-6 text-[var(--ck-text-primary)] shadow-[var(--ck-elevation-md)]",
    className,
  );

  return (
    <AnimatePresence>
      <motion.div
        key="animated-card"
        initial={{ opacity: 0, scale: 0 }}
        animate={{ opacity: 1, scale: 1 }}
        exit={{ opacity: 0, scale: 0 }}
        transition={{
          duration: 0.3,
          scale: { type: "spring", damping: 20, stiffness: 150 },
        }}
        className={divStyles}
      >
        {children}
      </motion.div>
    </AnimatePresence>
  );
}
