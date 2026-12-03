import type { ReactNode } from "react";

/**
 * Where a tool call stands. "unfinished" is a call whose result never came
 * because the run ended first; "stopped" is a person's Stop.
 */
export type ToolCallRowState =
  | "running"
  | "unfinished"
  | "stopped"
  | "failed"
  | "done";

export type ToolCallRowProps = {
  /** Shown once the call succeeds; other states draw their own glyph. */
  icon: ReactNode;
  /** Present tense while running ("Changing the theme…"), past when done. */
  label: string;
  /** The one argument a person cares about, e.g. the new colour. */
  detail?: ReactNode;
  state: ToolCallRowState;
};

/** One compact transcript line for an agent tool call. */
export function ToolCallRow({ icon, label, detail, state }: ToolCallRowProps) {
  const failed = state === "failed";
  return (
    <div
      role={failed ? "alert" : "status"}
      className="my-1 flex min-w-0 items-center gap-2 text-sm"
      data-tool-state={state}
    >
      <span
        aria-hidden="true"
        className={`flex size-6 shrink-0 items-center justify-center rounded-full ${
          failed
            ? "bg-[#fdecec] text-[#b42318]"
            : "bg-[var(--ck-grey-200)] text-[var(--ck-text-primary)]"
        }`}
      >
        {state === "running" ? (
          <Spinner />
        ) : state === "done" ? (
          icon
        ) : failed ? (
          <AlertIcon />
        ) : (
          <NotDoneIcon />
        )}
      </span>
      <span
        className={`shrink-0 font-medium ${
          failed ? "text-[#b42318]" : "text-[var(--ck-text-primary)]"
        }`}
      >
        {label}
      </span>
      {detail && (
        <span className="flex min-w-0 items-center gap-1.5 truncate text-[var(--ck-text-secondary)]">
          {detail}
        </span>
      )}
    </div>
  );
}

/** A slashed circle, for a call that stopped or never finished. */
function NotDoneIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      className="size-3.5"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
    >
      <circle cx="12" cy="12" r="9" />
      <path d="m5.6 5.6 12.8 12.8" />
    </svg>
  );
}

/** A circled exclamation mark, for a call that failed. */
function AlertIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      className="size-3.5"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
    >
      <circle cx="12" cy="12" r="9" />
      <path d="M12 8v4" />
      <path d="M12 16h.01" />
    </svg>
  );
}

function Spinner() {
  return (
    <svg
      viewBox="0 0 24 24"
      className="size-3.5 animate-spin"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
      strokeLinecap="round"
    >
      <path d="M21 12a9 9 0 1 1-6.22-8.56" />
    </svg>
  );
}

/** A paint-palette glyph for the theme tool. */
export function PaletteIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      className="size-3.5"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M12 22a10 10 0 1 1 10-10c0 2.76-2.24 4-4 4h-2a2 2 0 0 0-1.6 3.2A1.7 1.7 0 0 1 12 22Z" />
      <circle cx="7.5" cy="10.5" r="1" fill="currentColor" />
      <circle cx="12" cy="7.5" r="1" fill="currentColor" />
      <circle cx="16.5" cy="10.5" r="1" fill="currentColor" />
    </svg>
  );
}
