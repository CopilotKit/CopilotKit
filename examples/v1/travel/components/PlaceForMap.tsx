import { useTrips } from "@/lib/hooks/use-trips";
import type { Map } from "leaflet";
import { Button } from "./ui/button";
import { Trash, MoreHorizontal } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { EditPlace } from "./EditPlace";
import { useState } from "react";
import { PlaceCard } from "./PlaceCard";
import type { Place } from "@/lib/types";

export type PlaceProps = {
  place: Place;
  number: number;
  map?: Map;
};

export function PlaceForMap({ place, number, map }: PlaceProps) {
  const { selectedTrip, deletePlace } = useTrips();
  const [dropdownOpen, setDropdownOpen] = useState(false);

  if (!selectedTrip) return null;

  const handleDelete = () => {
    deletePlace(selectedTrip.id, place.id);
  };

  const actions = (
    // Not modal, so opening it does not lock page scroll (see TripSelect).
    <DropdownMenu
      modal={false}
      open={dropdownOpen}
      onOpenChange={setDropdownOpen}
    >
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          aria-label={`Actions for ${place.name}`}
          className="-my-1 -mr-1 size-8 shrink-0 text-[var(--ck-text-secondary)] hover:bg-white hover:text-[var(--ck-text-primary)]"
        >
          <MoreHorizontal className="size-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <EditPlace place={place} onOpenChange={setDropdownOpen} />
        <DropdownMenuItem onClick={handleDelete} className="text-destructive">
          <Trash className="mr-2 size-4" />
          Delete
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );

  return (
    <PlaceCard
      shouldShowCheckbox={false}
      className="hover:bg-[var(--ck-white-70)]"
      place={place}
      number={number}
      actions={actions}
      onMouseEnter={() => {
        if (map) {
          map.panTo([place.latitude, place.longitude]);
        }
      }}
    />
  );
}
