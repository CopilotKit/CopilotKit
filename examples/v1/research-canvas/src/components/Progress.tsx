import { cn } from "@/lib/utils";
import { CheckIcon, LoaderCircle } from "lucide-react";
import { truncateUrl } from "@/lib/utils";

export function Progress({
  logs,
}: {
  logs: {
    message: string;
    done: boolean;
  }[];
}) {
  if (logs.length === 0) {
    return null;
  }

  const activeIndex = logs.findIndex((log) => !log.done);

  return (
    <div data-test-id="progress-steps" aria-live="polite">
      <ol className="text-sm">
        {logs.map((log, index) => (
          <li
            key={index}
            data-test-id="progress-step-item"
            className={cn(
              "flex gap-3",
              !log.done && index !== activeIndex && "opacity-60",
            )}
          >
            <div className="flex w-4 shrink-0 flex-col items-center">
              <div
                className={cn(
                  "mt-1 flex size-4 items-center justify-center rounded-full",
                  log.done
                    ? "bg-[var(--ck-text-primary)] text-white"
                    : "bg-white text-[var(--ck-text-primary)]",
                )}
                data-test-id={
                  log.done
                    ? "progress-step-item_done"
                    : "progress-step-item_loading"
                }
              >
                {log.done ? (
                  <CheckIcon aria-hidden="true" className="size-3" />
                ) : (
                  <LoaderCircle
                    aria-hidden="true"
                    className="size-3 animate-spin"
                  />
                )}
              </div>
              {index < logs.length - 1 && (
                <div className="w-px flex-1 bg-[var(--ck-grey-600)]" />
              )}
            </div>
            <div
              className="min-w-0 flex-1 truncate pb-2 text-xs leading-6 text-[var(--ck-text-secondary)]"
              title={log.message}
            >
              <span className="sr-only">
                {log.done ? "Done: " : "Working: "}
              </span>
              {log.message.replace(
                /https?:\/\/[^\s]+/g, // Regex to match URLs
                (url) => truncateUrl(url), // Replace with truncated URL
              )}
            </div>
          </li>
        ))}
      </ol>
    </div>
  );
}
