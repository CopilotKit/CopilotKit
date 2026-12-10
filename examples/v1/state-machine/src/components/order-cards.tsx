import { motion } from "motion/react";
import type { Order } from "@/lib/types";
import Image from "next/image";

interface OrderCardsProps {
  orders: Order[];
}

export function OrderCard({ order, index }: { order: Order; index: number }) {
  return (
    // Sized by the card's own width, not the screen's: the orders panel is
    // narrowest beside the chat on a tablet, where a photo beside the details
    // would leave the car's name one word per line. There the photo goes on
    // top instead.
    <div className="@container rounded-[var(--ck-radius-card)] bg-[var(--ck-grey-200)]">
      <div className="flex flex-col gap-3 p-3 @min-[18rem]:flex-row @min-[18rem]:items-start">
        {/* Car Image */}
        <div className="relative shrink-0 @min-[18rem]:w-28 @min-[26rem]:w-[140px]">
          <div className="aspect-[16/9] overflow-hidden rounded-[var(--ck-radius-item)] bg-[var(--ck-grey-200)] @min-[18rem]:aspect-[4/3]">
            <Image
              width={280}
              height={210}
              src={order.car.image?.src || ""}
              alt={order.car.image?.alt || ""}
              className="h-full w-full object-cover"
            />
          </div>
          <div className="absolute top-1.5 left-1.5">
            <div className="rounded-[var(--ck-radius-item)] bg-white px-1.5 py-0.5 font-mono text-[11px] font-medium text-[var(--ck-text-primary)]">
              #{String(index + 1).padStart(3, "0")}
            </div>
          </div>
        </div>

        {/* Content */}
        <div className="flex min-w-0 flex-1 flex-wrap items-start justify-between gap-x-4 gap-y-1">
          <div className="min-w-0">
            <h3 className="mb-1 font-medium text-[var(--ck-text-primary)]">
              {order.car.year} {order.car.make} {order.car.model}
            </h3>
            <div className="flex items-center text-sm text-[var(--ck-text-secondary)]">
              <svg
                aria-hidden="true"
                className="mr-1.5 h-4 w-4 shrink-0"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={1.5}
                  d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z"
                />
              </svg>
              <span className="truncate">{order.contactInfo.name}</span>
            </div>
          </div>
          <div className="shrink-0">
            <div className="mb-1 font-semibold tabular-nums text-[var(--ck-text-primary)]">
              ${order.car.price?.toLocaleString()}
            </div>
            {order.paymentType === "card" ? (
              <div className="flex items-center text-sm text-[var(--ck-text-secondary)]">
                <svg
                  aria-hidden="true"
                  className="mr-1.5 h-4 w-4"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={1.5}
                    d="M3 10h18M7 15h1m4 0h1m-7 4h12a3 3 0 003-3V8a3 3 0 00-3-3H6a3 3 0 00-3 3v8a3 3 0 003 3z"
                  />
                </svg>
                <span className="sr-only">Card ending in</span>
                •••• {order.cardInfo?.cardNumber?.slice(-4)}
              </div>
            ) : (
              <div className="flex items-center text-sm text-[var(--ck-text-secondary)]">
                <svg
                  aria-hidden="true"
                  className="mr-1.5 h-4 w-4"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={1.5}
                    d="M12 8c-1.657 0-3 .895-3 2s1.343 2 3 2 3 .895 3 2-1.343 2-3 2m0-8c1.11 0 2.08.402 2.599 1M12 8V7m0 1v8m0 0v1m0-1c-1.11 0-2.08-.402-2.599-1M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
                  />
                </svg>
                <span className="sr-only">Financed over</span>
                {order.financingInfo?.loanTerm}mo
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/** Move keyboard focus to the chat box so a person can start talking to Fio. */
function focusChatInput() {
  document
    .querySelector<HTMLTextAreaElement>('[data-testid="copilot-chat-textarea"]')
    ?.focus();
}

export function OrderCards({ orders }: OrderCardsProps) {
  if (!orders.length) {
    return (
      <div className="flex h-full flex-col items-center justify-center p-6">
        <div className="relative mb-4 h-16 w-16">
          <svg
            aria-hidden="true"
            className="h-full w-full text-[var(--ck-grey-600)]"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={1.5}
              d="M12 4v1m6 11h2m-6 0h-2v4m0-11v3m0 0h.01M12 12h4.01M16 20h4M4 12h4m12 0h.01M5 8h2a1 1 0 001-1V5a1 1 0 00-1-1H5a1 1 0 00-1 1v2a1 1 0 001 1zm12 0h2a1 1 0 001-1V5a1 1 0 00-1-1h-2a1 1 0 00-1 1v2a1 1 0 001 1zM5 20h2a1 1 0 001-1v-2a1 1 0 00-1-1H5a1 1 0 00-1 1v2a1 1 0 001 1z"
            />
          </svg>
          <div
            aria-hidden="true"
            className="absolute -right-2 -bottom-2 flex h-8 w-8 items-center justify-center rounded-full bg-[var(--ck-text-primary)] text-[10px] font-bold text-white"
          >
            FIO
          </div>
        </div>
        <h3 className="mb-1 font-medium text-[var(--ck-text-primary)]">
          No Vehicle Orders Yet
        </h3>
        <p className="mb-4 max-w-[240px] text-center text-sm text-[var(--ck-text-secondary)]">
          Ready to find your perfect vehicle? Start a conversation with Fio,
          your personal sales assistant.
        </p>
        <button
          type="button"
          onClick={focusChatInput}
          className="inline-flex h-9 items-center rounded-[var(--ck-radius-card)] bg-[var(--ck-text-primary)] px-4 text-sm font-medium text-white transition-opacity hover:opacity-85"
        >
          <svg
            aria-hidden="true"
            className="mr-2 h-4 w-4"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z"
            />
          </svg>
          Chat with Fio
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-2">
      {orders.map((order, index) => (
        <motion.div
          key={index}
          initial={{ opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.2, delay: index * 0.05 }}
        >
          <OrderCard order={order} index={index} />
        </motion.div>
      ))}
    </div>
  );
}
