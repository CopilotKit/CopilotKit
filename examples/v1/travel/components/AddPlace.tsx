import { Button } from "@/components/ui/button";
import { useTrips } from "@/lib/hooks/use-trips";
import { Plus, MapPin, X } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useEffect, useRef, useState } from "react";
import type { LeafletMouseEvent, Map } from "leaflet";
import { Marker } from "leaflet";
import { PlaceForm } from "./PlaceForm";
import type { Place } from "@/lib/types";
import { cn } from "@/lib/utils";

export type AddPlaceProps = {
  map: Map;
  /** Icon-only trigger for the phone layout's map overlay. */
  compact?: boolean;
  className?: string;
};

export function AddPlace({ map, compact = false, className }: AddPlaceProps) {
  const { selectedTrip, addPlace } = useTrips();
  const [open, setOpen] = useState(false);
  const [marker, setMarker] = useState<Marker | null>(null);
  const [position, setPosition] = useState<[number, number] | null>(null);
  const [isPlacing, setIsPlacing] = useState(false);
  const clickHandler = useRef<((e: LeafletMouseEvent) => void) | null>(null);

  // Never leave a pending map click behind.
  useEffect(
    () => () => {
      if (clickHandler.current) map.off("click", clickHandler.current);
      map.getContainer().style.cursor = "";
    },
    [map],
  );

  if (!selectedTrip) return null;

  const handleStartPlacing = () => {
    setIsPlacing(true);
    map.getContainer().style.cursor = "crosshair";

    const handler = (e: LeafletMouseEvent) => {
      const latlng = e.latlng;
      if (marker) {
        marker.remove();
      }
      const newMarker = new Marker(latlng).addTo(map);
      setMarker(newMarker);
      setPosition([latlng.lat, latlng.lng]);
      map.getContainer().style.cursor = "";
      map.off("click", handler);
      clickHandler.current = null;
      setIsPlacing(false);
      setOpen(true);
    };

    clickHandler.current = handler;
    map.on("click", handler);
  };

  const handleStopPlacing = () => {
    setIsPlacing(false);
    map.getContainer().style.cursor = "";
    if (clickHandler.current) {
      map.off("click", clickHandler.current);
      clickHandler.current = null;
    }
  };

  const discardMarker = () => {
    setPosition(null);
    if (marker) {
      marker.remove();
      setMarker(null);
    }
  };

  const handleAddPlace = (place: Place) => {
    if (!position) return;

    const [latitude, longitude] = position;
    const newPlace = {
      ...place,
      latitude,
      longitude,
    };

    addPlace(selectedTrip.id, newPlace);

    setOpen(false);
    discardMarker();
  };

  return (
    <>
      {isPlacing ? (
        <Button
          aria-pressed="true"
          onClick={handleStopPlacing}
          className={cn(
            "gap-1.5 rounded-[var(--ck-radius-card)] shadow-[var(--ck-elevation-md)]",
            compact ? "h-14 px-4" : "h-8 w-full px-3",
            className,
          )}
        >
          <MapPin aria-hidden="true" className="size-4" />
          <span className="flex-1 text-left">
            {compact ? "Tap the map" : "Click the map to place it"}
          </span>
          <X aria-label="Cancel" className="size-4" />
        </Button>
      ) : (
        <Button
          variant="ghost"
          onClick={handleStartPlacing}
          aria-label={compact ? "Add a place" : undefined}
          className={cn(
            "gap-1.5 rounded-[var(--ck-radius-card)] text-sm font-medium",
            compact
              ? "size-14 shrink-0 bg-white shadow-[var(--ck-elevation-md)] hover:bg-[var(--ck-grey-100)]"
              : "h-8 w-full justify-start border border-dashed border-[var(--ck-grey-600)] px-3 text-[var(--ck-text-secondary)] hover:border-solid hover:bg-[var(--ck-white-70)] hover:text-[var(--ck-text-primary)]",
            className,
          )}
        >
          <Plus aria-hidden="true" className="size-4" />
          {!compact && "Add place"}
        </Button>
      )}

      <Dialog
        open={open}
        onOpenChange={(nextOpen) => {
          setOpen(nextOpen);
          if (!nextOpen) discardMarker();
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Add a place</DialogTitle>
          </DialogHeader>
          <PlaceForm onSubmit={handleAddPlace} />
        </DialogContent>
      </Dialog>
    </>
  );
}
