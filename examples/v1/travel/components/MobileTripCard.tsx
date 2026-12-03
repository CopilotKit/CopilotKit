import { useTrips } from "@/lib/hooks/use-trips";
import { cn } from "@/lib/utils";
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerTitle,
  DrawerTrigger,
} from "./ui/drawer";
import { ChevronUp, Plane } from "lucide-react";
import { TripSelect } from "./TripSelect";
import { TripContent } from "./TripContent";
import type { Map } from "leaflet";

export type MobileTripCardProps = {
  className?: string;
  map?: Map;
};

/** Phone layout: a trip bar over the map that opens the trip as a sheet. */
export function MobileTripCard({ className, map }: MobileTripCardProps) {
  const { selectedTrip } = useTrips();
  const placeCount = selectedTrip?.places.length ?? 0;
  const summary = selectedTrip
    ? `${placeCount} place${placeCount === 1 ? "" : "s"}`
    : "No trip selected";

  return (
    <Drawer shouldScaleBackground={false}>
      <DrawerTrigger asChild>
        <button
          type="button"
          className={cn(
            "flex h-14 min-w-0 flex-1 items-center gap-3 rounded-[var(--ck-radius-card)] bg-white px-4 text-left shadow-[var(--ck-elevation-md)] transition-colors hover:bg-[var(--ck-grey-100)]",
            className,
          )}
        >
          <Plane aria-hidden="true" className="size-4 shrink-0" />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-semibold text-[var(--ck-text-primary)]">
              {selectedTrip?.name ?? "Your trips"}
            </span>
            <span className="block truncate text-xs text-[var(--ck-text-secondary)]">
              {summary}
            </span>
          </span>
          <ChevronUp aria-hidden="true" className="size-4 shrink-0" />
        </button>
      </DrawerTrigger>
      <DrawerContent className="flex max-h-[80dvh] flex-col border-none bg-[var(--ck-grey-100)]">
        <div className="flex items-start gap-2 px-4 pt-3 pb-2">
          <div className="min-w-0 flex-1">
            <DrawerTitle className="truncate text-lg leading-6 font-medium text-[var(--ck-text-primary)]">
              {selectedTrip?.name ?? "Your trips"}
            </DrawerTitle>
            <DrawerDescription className="mt-0.5 text-xs text-[var(--ck-text-secondary)]">
              {summary}
            </DrawerDescription>
          </div>
          <TripSelect />
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-[max(1rem,env(safe-area-inset-bottom))]">
          <TripContent map={map} trip={selectedTrip ?? null} />
        </div>
      </DrawerContent>
    </Drawer>
  );
}
