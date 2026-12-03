import type { Trip } from "@/lib/types";
import type { Map } from "leaflet";
import { MapPin, Plane } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { PlaceForMap } from "@/components/PlaceForMap";
import { useTrips } from "@/lib/hooks/use-trips";

export type TripContentProps = {
  map?: Map;
  trip: Trip | null;
};

function EmptyState({
  icon: Icon,
  title,
  children,
}: {
  icon: LucideIcon;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col items-center gap-2 px-6 py-10 text-center">
      <span
        aria-hidden="true"
        className="mb-1 flex size-10 items-center justify-center rounded-full bg-[var(--ck-white-70)] text-[var(--ck-text-primary)]"
      >
        <Icon className="size-4" />
      </span>
      <p className="text-sm font-semibold text-[var(--ck-text-primary)]">
        {title}
      </p>
      <p className="max-w-64 text-sm leading-5 text-[var(--ck-text-secondary)]">
        {children}
      </p>
    </div>
  );
}

/** The places in a trip, or what to do when there is nothing to show yet. */
export function TripContent({ map, trip }: TripContentProps) {
  const { trips } = useTrips();

  if (!trip) {
    return trips.length === 0 ? (
      <EmptyState icon={Plane} title="No trips yet">
        Ask the assistant to plan one, like “Plan a weekend in Lisbon”.
      </EmptyState>
    ) : (
      <EmptyState icon={Plane} title="Pick a trip">
        Choose one from Trips, or ask the assistant to plan a new one.
      </EmptyState>
    );
  }

  if (trip.places.length === 0) {
    return (
      <EmptyState icon={MapPin} title="No places yet">
        Use Add place to pin one on the map, or ask the assistant for ideas.
      </EmptyState>
    );
  }

  return (
    <ol className="flex flex-col gap-1">
      {trip.places.map((place, i) => (
        <li key={place.id}>
          <PlaceForMap place={place} map={map} number={i + 1} />
        </li>
      ))}
    </ol>
  );
}
