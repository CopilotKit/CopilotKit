import { Button } from "@/components/ui/button";
import { Trash2 } from "lucide-react";
import type { Resource } from "@/lib/types";
import { truncateUrl } from "@/lib/utils";

type ResourcesProps = {
  resources: Resource[];
  customWidth?: number;
  handleCardClick?: (resource: Resource) => void;
  removeResource?: (url: string) => void;
};

export function Resources({
  resources,
  handleCardClick,
  removeResource,
  customWidth,
}: ResourcesProps) {
  return (
    <div data-test-id="resources" className="flex gap-2 overflow-x-auto pb-1">
      {resources.map((resource, idx) => (
        <div
          data-test-id={`resource`}
          key={idx}
          role={handleCardClick ? "button" : undefined}
          tabIndex={handleCardClick ? 0 : undefined}
          aria-label={handleCardClick ? `Edit ${resource.title}` : undefined}
          className={
            "relative flex-none rounded-[var(--ck-radius-card)] border border-[var(--ck-border-container)] bg-white p-4 text-left" +
            (handleCardClick
              ? " cursor-pointer transition-colors hover:border-[var(--ck-grey-600)]"
              : "")
          }
          style={{ width: customWidth ?? 280 }}
          onClick={() => handleCardClick?.(resource)}
          onKeyDown={(e) => {
            if (!handleCardClick || e.target !== e.currentTarget) return;
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              handleCardClick(resource);
            }
          }}
        >
          <h3
            className={
              "truncate text-[15px] font-semibold text-[var(--ck-text-primary)]" +
              (removeResource ? " pr-8" : "")
            }
          >
            {resource.title}
          </h3>
          <p className="mt-1 line-clamp-3 text-sm break-words text-[var(--ck-text-secondary)]">
            {resource.description}
          </p>
          {resource.description && (
            <a
              href={resource.url}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(e) => e.stopPropagation()}
              className="mt-3 flex min-w-0 items-center gap-2 text-xs text-[var(--ck-text-secondary)] hover:text-[var(--ck-text-primary)] hover:underline"
              title={resource.url}
            >
              <img
                src={`https://www.google.com/s2/favicons?domain=${resource.url}`}
                alt=""
                className="size-4 shrink-0"
              />
              <span className="truncate">{truncateUrl(resource.url)}</span>
            </a>
          )}
          {removeResource && (
            <Button
              data-test-id="remove-resource"
              variant="ghost"
              size="icon"
              className="absolute top-2 right-2 size-8 text-[var(--ck-text-secondary)] hover:bg-[#fdecec] hover:text-[#b42318]"
              onClick={(e) => {
                e.stopPropagation();
                removeResource?.(resource.url);
              }}
              aria-label={`Remove ${resource.url}`}
            >
              <Trash2 className="size-4" />
            </Button>
          )}
        </div>
      ))}
    </div>
  );
}
