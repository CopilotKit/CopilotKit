"use client";

import { useTrips } from "@/lib/hooks/use-trips";
import type { Map } from "leaflet";
import { TripSelect } from "@/components/TripSelect";
import { TripContent } from "@/components/TripContent";
import { AddPlace } from "@/components/AddPlace";
import { cn } from "@/lib/utils";

export type TripCardProps = {
  className?: string;
  map?: Map;
};

/** Desktop trip panel beside the map: the selected trip and its places. */
export function TripCard({ className, map }: TripCardProps) {
  const { selectedTrip } = useTrips();
  const placeCount = selectedTrip?.places.length ?? 0;

  return (
    <section
      aria-label="Selected trip"
      className={cn("ck-glass flex min-h-0 flex-col", className)}
    >
      <header className="flex items-start gap-2 p-4 pb-3">
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-lg leading-6 font-medium text-[var(--ck-text-primary)]">
            {selectedTrip?.name ?? "Your trips"}
          </h2>
          <p className="mt-0.5 text-xs text-[var(--ck-text-secondary)]">
            {selectedTrip
              ? `${placeCount} place${placeCount === 1 ? "" : "s"}`
              : "No trip selected"}
          </p>
        </div>
        <TripSelect />
      </header>
      {selectedTrip && map && (
        <div className="px-4 pb-2">
          <AddPlace map={map} />
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        <TripContent map={map} trip={selectedTrip ?? null} />
      </div>
    </section>
  );
}
