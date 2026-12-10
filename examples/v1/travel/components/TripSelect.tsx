"use client";

import { useTrips } from "@/lib/hooks/use-trips";
import { Button } from "./ui/button";
import { Check, ChevronDown, Plane } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";

export function TripSelect({ className }: { className?: string }) {
  const { trips, selectedTripId, setSelectedTripId } = useTrips();

  return (
    // Not modal: a modal menu locks page scroll by padding <body>, which
    // copies the chat sidebar's margin and shrinks the whole page.
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          disabled={trips.length === 0}
          className={cn(
            "h-8 shrink-0 gap-1.5 rounded-[var(--ck-radius-card)] px-3 text-sm font-medium hover:bg-[var(--ck-grey-200)]",
            className,
          )}
        >
          <Plane aria-hidden="true" className="size-4" />
          Trips
          <ChevronDown aria-hidden="true" className="size-3.5" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-56">
        <DropdownMenuLabel className="text-xs font-medium text-[var(--ck-text-secondary)]">
          Your trips
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        {trips?.map((trip) => (
          <DropdownMenuItem
            className={cn(
              "flex items-center gap-2",
              selectedTripId === trip.id && "font-semibold",
            )}
            key={trip.id}
            onClick={() => setSelectedTripId(trip.id)}
          >
            <span className="flex-1 truncate">{trip.name}</span>
            {selectedTripId === trip.id && (
              <Check aria-label="Selected" className="size-4" />
            )}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
