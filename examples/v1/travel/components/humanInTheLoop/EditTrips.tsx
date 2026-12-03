import type { Place, Trip } from "@/lib/types";
import { PlaceCard } from "@/components/PlaceCard";
import { X, Save } from "lucide-react";
import { ActionButtons } from "./ActionButtons";
import type { PlaceSelectionsByTrip } from "./ActionButtons";
import { ToolCallStatus } from "@copilotkit/react-core/v2";
import { decisionTitle } from "./decision";
import { useReviewStatus } from "./review-status";
import { useState } from "react";

export type EditTripsProps = {
  args: Partial<{ trips: Trip[] }>;
  status: ToolCallStatus;
  result?: string;
  respond?: (result: unknown) => Promise<void>;
  trips: Trip[];
};

/** Return only places added or removed by the proposal. */
function getDelta(arr1: Place[], arr2: Place[]): Place[] {
  const arr2Ids = new Set(arr2.map((item) => item.id));
  const arr1Ids = new Set(arr1.map((item) => item.id));
  const onlyInArr1 = arr1.filter((item) => !arr2Ids.has(item.id));
  const onlyInArr2 = arr2.filter((item) => !arr1Ids.has(item.id));
  return [...onlyInArr1, ...onlyInArr2];
}

export const EditTrips = ({
  args,
  status: callStatus,
  result,
  respond,
  trips,
}: EditTripsProps) => {
  const status = useReviewStatus(callStatus);
  const [selectedPlaceIdsByTrip, setSelectedPlaceIdsByTrip] = useState(
    new Map<string, Set<string>>(),
  );
  const handleCheck = (tripId: string, placeId: string, checked: boolean) => {
    setSelectedPlaceIdsByTrip((previousSelections) => {
      const nextSelections: PlaceSelectionsByTrip = new Map(previousSelections);
      const selectedPlaceIds = new Set(
        nextSelections.get(tripId) ??
          args.trips
            ?.find((trip) => trip.id === tripId)
            ?.places.map((place) => place.id),
      );
      if (checked) {
        selectedPlaceIds.add(placeId);
      } else {
        selectedPlaceIds.delete(placeId);
      }
      nextSelections.set(tripId, selectedPlaceIds);
      return nextSelections;
    });
  };

  return (
    <div className="w-full space-y-3 rounded-[var(--ck-radius-card)] border border-[var(--ck-border-container)] bg-[var(--ck-grey-100)] p-4 text-[var(--ck-text-primary)]">
      <div>
        <p className="text-sm font-semibold">
          {decisionTitle(status, result, {
            pending: "Save these changes?",
            approved: "Changes saved",
            cancelled: "Changes discarded",
          })}
        </p>
        {status !== ToolCallStatus.Complete && (
          <p className="mt-0.5 text-xs leading-5 text-[var(--ck-text-secondary)]">
            Ticked places are kept. Places that did not change stay as they are.
          </p>
        )}
      </div>
      {Array.isArray(args.trips) &&
        args.trips.length > 0 &&
        args.trips.map(
          (trip: Trip) =>
            trip.id &&
            trip.places &&
            Array.isArray(trip.places) && (
              <section key={trip.id} aria-label={trip.name}>
                <h3 className="text-sm font-semibold">{trip.name}</h3>
                <ul className="divide-y divide-[var(--ck-border-container)]">
                  {getDelta(
                    trip.places,
                    trips.find((currentTrip) => currentTrip.id === trip.id)
                      ?.places || [],
                  ).map((place) => (
                    <li key={place.id}>
                      <PlaceCard
                        className="px-0"
                        place={place}
                        shouldShowCheckbox={status !== ToolCallStatus.Complete}
                        checked={
                          selectedPlaceIdsByTrip.get(trip.id)?.has(place.id) ??
                          trip.places.some(
                            (proposedPlace) => proposedPlace.id === place.id,
                          )
                        }
                        onCheck={(checked) =>
                          handleCheck(trip.id, place.id, checked)
                        }
                      />
                    </li>
                  ))}
                </ul>
              </section>
            ),
        )}
      {status !== ToolCallStatus.Complete && (
        <ActionButtons
          status={status}
          respond={respond}
          tripPlaceIds={args.trips?.map((trip: Trip) => ({
            tripId: trip.id,
            placeIds: trip.places?.map((place: Place) => place.id),
          }))}
          selectedPlaceIdsByTrip={selectedPlaceIdsByTrip}
          approve={
            <>
              <Save className="size-4" /> Save
            </>
          }
          reject={
            <>
              <X className="size-4" /> Cancel
            </>
          }
          type="edit"
          setSelectedPlaceIdsByTrip={setSelectedPlaceIdsByTrip}
        />
      )}
    </div>
  );
};
