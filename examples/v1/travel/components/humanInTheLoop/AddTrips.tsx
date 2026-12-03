import type { Place, Trip } from "@/lib/types";
import { PlaceCard } from "@/components/PlaceCard";
import { X, Plus } from "lucide-react";
import { ActionButtons } from "./ActionButtons";
import type { PlaceSelectionsByTrip } from "./ActionButtons";
import { ToolCallStatus } from "@copilotkit/react-core/v2";
import { decisionTitle } from "./decision";
import { useReviewStatus } from "./review-status";
import { useState } from "react";

export type AddTripsProps = {
  args: Partial<{ trips: Trip[] }>;
  status: ToolCallStatus;
  result?: string;
  respond?: (result: unknown) => Promise<void>;
};

export const AddTrips = ({
  args,
  status: callStatus,
  result,
  respond,
}: AddTripsProps) => {
  const status = useReviewStatus(callStatus);
  const [selectedPlaceIdsByTrip, setSelectedPlaceIdsByTrip] = useState(
    new Map<string, Set<string>>(),
  );
  const handleCheck = (tripId: string, placeId: string, checked: boolean) => {
    setSelectedPlaceIdsByTrip((previousSelections) => {
      const nextSelections: PlaceSelectionsByTrip = new Map(previousSelections);
      const selectedPlaceIds = new Set(nextSelections.get(tripId));
      if (checked) {
        selectedPlaceIds.add(placeId);
      } else {
        selectedPlaceIds.delete(placeId);
      }
      nextSelections.set(tripId, selectedPlaceIds);
      return nextSelections;
    });
  };

  const tripCount = args.trips?.length ?? 0;

  return (
    <div className="w-full space-y-3 rounded-[var(--ck-radius-card)] border border-[var(--ck-border-container)] bg-[var(--ck-grey-100)] p-4 text-[var(--ck-text-primary)]">
      <div>
        <p className="text-sm font-semibold">
          {decisionTitle(status, result, {
            pending:
              tripCount === 1 ? "Add this trip?" : `Add ${tripCount} trips?`,
            approved: tripCount === 1 ? "Trip added" : "Trips added",
            cancelled: "Not added",
          })}
        </p>
        {status !== ToolCallStatus.Complete && (
          <p className="mt-0.5 text-xs leading-5 text-[var(--ck-text-secondary)]">
            Tick places to add only those. Otherwise every place is added.
          </p>
        )}
      </div>
      {args.trips?.map((trip: Trip) => (
        <section key={trip.id} aria-label={trip.name}>
          <h3 className="text-sm font-semibold">{trip.name}</h3>
          <ul className="divide-y divide-[var(--ck-border-container)]">
            {trip.places?.map((place) => (
              <li key={place.id}>
                <PlaceCard
                  className="px-0"
                  place={place}
                  shouldShowCheckbox={status !== ToolCallStatus.Complete}
                  // Always a boolean, so the checkbox stays controlled
                  // before anything is ticked.
                  checked={
                    selectedPlaceIdsByTrip.get(trip.id)?.has(place.id) ?? false
                  }
                  onCheck={(checked) =>
                    handleCheck(trip.id, place.id, checked as boolean)
                  }
                />
              </li>
            ))}
          </ul>
        </section>
      ))}
      {status !== ToolCallStatus.Complete && (
        <ActionButtons
          selectedPlaceIdsByTrip={selectedPlaceIdsByTrip}
          setSelectedPlaceIdsByTrip={setSelectedPlaceIdsByTrip}
          tripPlaceIds={args.trips?.map((trip: Trip) => ({
            tripId: trip.id,
            placeIds: trip.places?.map((place: Place) => place.id),
          }))}
          status={status}
          respond={respond}
          approve={
            <>
              <Plus className="size-4" /> Add
            </>
          }
          reject={
            <>
              <X className="size-4" /> Cancel
            </>
          }
        />
      )}
    </div>
  );
};
