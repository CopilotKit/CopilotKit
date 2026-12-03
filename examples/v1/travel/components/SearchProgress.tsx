import type { SearchProgress as SearchProgressType } from "@/lib/types";
import { LoaderCircle, Check, TriangleAlert } from "lucide-react";
import { cn } from "@/lib/utils";

export type SearchProgressProps = {
  className?: string;
  progress?: SearchProgressType[];
};

export function SearchProgressItem({
  progress,
}: {
  progress: SearchProgressType;
}) {
  return (
    <li className="flex min-w-0 items-center gap-2">
      {progress.failed ? (
        <TriangleAlert
          aria-label="Failed"
          className="size-3.5 shrink-0 text-red-700"
        />
      ) : progress.done ? (
        <Check
          aria-label="Done"
          className="size-3.5 shrink-0 text-emerald-700"
        />
      ) : (
        <LoaderCircle
          aria-label="Searching"
          className="size-3.5 shrink-0 animate-spin text-[var(--ck-text-secondary)]"
        />
      )}
      <span className="truncate first-letter:uppercase">{progress.query}</span>
    </li>
  );
}

/** The live per-query list under the search row while the agent searches. */
export function SearchProgress({ className, progress }: SearchProgressProps) {
  return (
    <ul
      className={cn(
        "flex flex-col gap-1 text-xs text-[var(--ck-text-secondary)]",
        className,
      )}
    >
      {progress?.map((p, i) => (
        <SearchProgressItem key={i} progress={p} />
      ))}
    </ul>
  );
}
