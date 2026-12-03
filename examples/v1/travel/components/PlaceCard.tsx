import type { Place } from "@/lib/types";
import { Stars } from "@/components/Stars";
import { MapPin } from "lucide-react";
import { useId } from "react";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { Checkbox } from "@/components/ui/checkbox";

type PlaceCardProps = {
  place: Place;
  className?: string;
  number?: number;
  actions?: ReactNode;
  onMouseEnter?: () => void;
  onMouseLeave?: () => void;
  checked?: boolean;
  onCheck?: (checked: boolean) => void;
  shouldShowCheckbox?: boolean;
};

/** One place as a list row: pin number or checkbox, name, rating, address. */
export function PlaceCard({
  place,
  actions,
  onMouseEnter,
  onMouseLeave,
  className,
  number,
  checked,
  onCheck,
  shouldShowCheckbox = true,
}: PlaceCardProps) {
  const checkboxId = useId();

  return (
    <div
      className={cn(
        "flex items-start gap-3 rounded-[var(--ck-radius-card)] p-3 transition-colors",
        className,
      )}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
    >
      {shouldShowCheckbox && (
        <Checkbox
          id={checkboxId}
          className="mt-1"
          checked={checked}
          onCheckedChange={(value) => onCheck?.(value === true)}
        />
      )}
      {number !== undefined && (
        <span
          aria-hidden="true"
          className="flex size-6 shrink-0 items-center justify-center rounded-full bg-[var(--ck-text-primary)] text-xs font-semibold text-white"
        >
          {number}
        </span>
      )}
      <div className="min-w-0 flex-1">
        <div className="flex items-start justify-between gap-2">
          {shouldShowCheckbox ? (
            <label
              htmlFor={checkboxId}
              className="cursor-pointer text-sm leading-6 font-semibold text-[var(--ck-text-primary)]"
            >
              {place.name}
            </label>
          ) : (
            <h3 className="text-sm leading-6 font-semibold text-[var(--ck-text-primary)]">
              {place.name}
            </h3>
          )}
          {actions}
        </div>
        {/* A rating of 0 and an empty address mean the place was not looked
            up (the agent is told not to make either up), so show neither
            rather than empty stars or a blank address line. The optional
            chaining covers a place still streaming in, before its address. */}
        {place.rating > 0 && <Stars rating={place.rating} className="mt-0.5" />}
        {place.address?.trim() && (
          <p className="mt-1.5 flex items-start gap-1.5 text-xs leading-5 text-[var(--ck-text-secondary)]">
            <MapPin aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
            <span>{place.address}</span>
          </p>
        )}
        {place.description && (
          <p className="mt-0.5 text-xs leading-5 text-[var(--ck-text-secondary)]">
            {place.description}
          </p>
        )}
      </div>
    </div>
  );
}
