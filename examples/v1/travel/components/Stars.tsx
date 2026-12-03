import { Star } from "lucide-react";
import { cn } from "@/lib/utils";

interface StarsProps {
  rating: number;
  showNumber?: boolean;
  interactive?: boolean;
  onHover?: (rating: number) => void;
  onRate?: (rating: number) => void;
  className?: string;
}

export function Stars({
  rating,
  showNumber = true,
  interactive = false,
  onHover,
  onRate,
  className,
}: StarsProps) {
  if (interactive) {
    return (
      <div
        role="radiogroup"
        aria-label="Rating"
        className={cn("flex items-center gap-0.5", className)}
      >
        {[1, 2, 3, 4, 5].map((star) => (
          <button
            key={star}
            type="button"
            role="radio"
            aria-checked={Math.round(rating) === star}
            aria-label={`${star} star${star === 1 ? "" : "s"}`}
            className="rounded-[var(--ck-radius-item)] p-0.5 transition-transform hover:scale-110"
            onMouseEnter={() => onHover?.(star)}
            onMouseLeave={() => onHover?.(0)}
            onFocus={() => onHover?.(star)}
            onBlur={() => onHover?.(0)}
            onClick={() => onRate?.(star)}
          >
            <Star
              aria-hidden="true"
              className={cn(
                "size-5",
                rating >= star
                  ? "fill-amber-400 text-amber-400"
                  : "text-[var(--ck-grey-600)]",
              )}
            />
          </button>
        ))}
      </div>
    );
  }

  return (
    <div
      className={cn("flex items-center", className)}
      aria-label={
        rating > 0 ? `Rated ${rating.toFixed(1)} out of 5` : "No rating"
      }
      role="img"
    >
      {[1, 2, 3, 4, 5].map((star) => (
        <div key={star} className="relative">
          <Star
            className="size-3.5 text-[var(--ck-grey-600)]"
            aria-hidden="true"
          />
          <div
            className="absolute inset-0 overflow-hidden"
            style={{
              width: `${Math.min(100, Math.max(0, (rating - (star - 1)) * 100))}%`,
            }}
          >
            <Star
              className="size-3.5 fill-amber-400 text-amber-400"
              aria-hidden="true"
            />
          </div>
        </div>
      ))}
      {showNumber && rating > 0 && (
        <span className="ml-1.5 text-xs font-medium text-[var(--ck-text-secondary)]">
          {rating.toFixed(1)}
        </span>
      )}
    </div>
  );
}
