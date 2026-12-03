// Shared classes for the cards Fio's tools draw in the chat, so every step of
// the order uses the same CopilotKit neutrals.

export const cardTitleClassName =
  "text-lg leading-6 font-semibold text-[var(--ck-text-primary)]";

export const cardDescriptionClassName =
  "text-sm text-[var(--ck-text-secondary)]";

export const fieldClassName =
  "h-10 w-full rounded-[var(--ck-radius-card)] border border-[var(--ck-border-container)] bg-white px-3 text-sm text-[var(--ck-text-primary)] placeholder:text-[var(--ck-text-secondary)] disabled:cursor-not-allowed disabled:bg-[var(--ck-grey-100)] disabled:text-[var(--ck-text-secondary)]";

export const primaryButtonClassName =
  "inline-flex h-10 items-center justify-center rounded-[var(--ck-radius-card)] bg-[var(--ck-text-primary)] px-4 text-sm font-medium text-white transition-opacity hover:opacity-85 disabled:cursor-not-allowed disabled:opacity-40";

export const secondaryButtonClassName =
  "inline-flex h-10 items-center justify-center rounded-[var(--ck-radius-card)] border border-[var(--ck-border-container)] px-4 text-sm font-medium text-[var(--ck-text-primary)] transition-colors hover:bg-[var(--ck-grey-100)] disabled:cursor-not-allowed disabled:opacity-40";
