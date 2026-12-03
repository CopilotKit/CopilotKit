import type { Trip } from "@/lib/types";
import { PlaceCard } from "@/components/PlaceCard";
import { X, Trash } from "lucide-react";
import { ActionButtons } from "./ActionButtons";
import { ToolCallStatus } from "@copilotkit/react-core/v2";
import { decisionTitle } from "./decision";
import { useReviewStatus } from "./review-status";

export type DeleteTripsProps = {
  args: Partial<{ trip_ids: string[] }>;
  status: ToolCallStatus;
  result?: string;
  respond?: (result: unknown) => Promise<void>;
  trips: readonly Trip[];
};

export const DeleteTrips = ({
  args,
  status: callStatus,
  result,
  respond,
  trips,
}: DeleteTripsProps) => {
  const status = useReviewStatus(callStatus);
  const tripsToDelete = trips.filter((trip: Trip) =>
    args?.trip_ids?.includes(trip.id),
  );

  return (
    <div className="w-full space-y-3 rounded-[var(--ck-radius-card)] border border-[var(--ck-border-container)] bg-[var(--ck-grey-100)] p-4 text-[var(--ck-text-primary)]">
      <p className="text-sm font-semibold">
        {decisionTitle(status, result, {
          pending:
            tripsToDelete.length === 1
              ? "Delete this trip?"
              : `Delete ${tripsToDelete.length} trips?`,
          approved: "Deleted",
          cancelled: "Kept",
        })}
      </p>
      {tripsToDelete.map((trip: Trip) => (
        <section key={trip.id} aria-label={trip.name}>
          <h3 className="text-sm font-semibold">{trip.name}</h3>
          <ul className="divide-y divide-[var(--ck-border-container)]">
            {trip.places?.map((place) => (
              <li key={place.id}>
                <PlaceCard
                  className="px-0"
                  place={place}
                  shouldShowCheckbox={false}
                />
              </li>
            ))}
          </ul>
        </section>
      ))}
      {status !== ToolCallStatus.Complete && (
        <ActionButtons
          status={status}
          respond={respond}
          approve={
            <>
              <Trash className="size-4" /> Delete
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
