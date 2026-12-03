import { CircleStop, LoaderCircle, TriangleAlert } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export type ToolCallRowProps = {
  icon: LucideIcon;
  /** Present tense while running ("Searching for places…"), past when done. */
  label: string;
  /** The one argument a person cares about, e.g. the search terms. */
  detail?: string;
  /**
   * "stopped" is for a call the person ended with Stop: nothing went wrong,
   * so it reads as neutral rather than as a failure.
   */
  state: "running" | "done" | "failed" | "stopped";
  children?: ReactNode;
};

/** One compact transcript line for an agent tool call. */
export function ToolCallRow({
  icon: Icon,
  label,
  detail,
  state,
  children,
}: ToolCallRowProps) {
  return (
    <div className="my-1 flex flex-col gap-1.5 text-sm" data-tool-state={state}>
      <div
        role={state === "failed" ? "alert" : "status"}
        className="flex min-w-0 items-center gap-2"
      >
        <span
          aria-hidden="true"
          className={cn(
            "flex size-6 shrink-0 items-center justify-center rounded-full",
            state === "failed"
              ? "bg-red-50 text-red-700"
              : state === "stopped"
                ? "bg-[var(--ck-grey-200)] text-[var(--ck-text-secondary)]"
                : "bg-[var(--ck-grey-200)] text-[var(--ck-text-primary)]",
          )}
        >
          {state === "running" ? (
            <LoaderCircle className="size-3.5 animate-spin" />
          ) : state === "failed" ? (
            <TriangleAlert className="size-3.5" />
          ) : state === "stopped" ? (
            <CircleStop className="size-3.5" />
          ) : (
            <Icon className="size-3.5" />
          )}
        </span>
        <span
          className={cn(
            "shrink-0 font-medium",
            state === "failed"
              ? "text-red-700"
              : state === "stopped"
                ? "text-[var(--ck-text-secondary)]"
                : "text-[var(--ck-text-primary)]",
          )}
        >
          {label}
        </span>
        {detail && (
          <span className="min-w-0 truncate text-[var(--ck-text-secondary)]">
            {detail}
          </span>
        )}
      </div>
      {children && <div className="pl-8">{children}</div>}
    </div>
  );
}
