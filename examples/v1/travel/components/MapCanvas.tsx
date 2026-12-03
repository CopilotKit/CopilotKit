import { MapContainer, TileLayer, Marker, Tooltip } from "react-leaflet";
import { useTrips } from "@/lib/hooks/use-trips";
import { useEffect, useState } from "react";
import type { Map } from "leaflet";
import { divIcon, latLngBounds } from "leaflet";
import { cn } from "@/lib/utils";
import { TripCard } from "@/components/TripCard";
import { PlaceCard } from "@/components/PlaceCard";
import { AddPlace } from "@/components/AddPlace";
import { useMediaQuery } from "@/lib/hooks/use-media-query";
import { MobileTripCard } from "./MobileTripCard";

export type MapCanvasProps = {
  className?: string;
};

export function MapCanvas({ className }: MapCanvasProps) {
  const [map, setMap] = useState<Map | null>(null);
  const { selectedTrip } = useTrips();
  const isDesktop = useMediaQuery("(min-width: 900px)");

  // The map's box changes when the chat docks or the window resizes; Leaflet
  // only notices when told, and keeps the same center when it is.
  useEffect(() => {
    if (!map) return;
    const observer = new ResizeObserver(() => map.invalidateSize());
    observer.observe(map.getContainer());
    return () => observer.disconnect();
  }, [map]);

  // Frame the selected trip when it, its saved view or its places change.
  // The saved center is the agent's guess at the city, and a pin can sit
  // outside it at that zoom, so a trip with places is fitted to its places.
  const tripId = selectedTrip?.id;
  const centerLatitude = selectedTrip?.center_latitude;
  const centerLongitude = selectedTrip?.center_longitude;
  const zoom = selectedTrip?.zoom;
  // A string, so the effect runs when a pin moves, not on every new array.
  const placeCoordinates = (selectedTrip?.places ?? [])
    .map(({ latitude, longitude }) => `${latitude},${longitude}`)
    .join(";");
  useEffect(() => {
    if (
      !map ||
      tripId === undefined ||
      centerLatitude === undefined ||
      centerLongitude === undefined ||
      zoom === undefined
    ) {
      return;
    }
    const points = placeCoordinates
      ? placeCoordinates
          .split(";")
          .map((pair) => pair.split(",").map(Number) as [number, number])
          .filter(
            ([latitude, longitude]) =>
              Number.isFinite(latitude) && Number.isFinite(longitude),
          )
      : [];
    if (points.length < 2) {
      map.setView(points[0] ?? [centerLatitude, centerLongitude], zoom);
      return;
    }
    map.fitBounds(latLngBounds(points), {
      // Room for the pins themselves, and on small screens for the trip card
      // and Add place button that sit over the bottom of the map.
      paddingTopLeft: [48, 48],
      paddingBottomRight: isDesktop ? [48, 48] : [48, 120],
      // Places a few streets apart should not zoom in past street level.
      maxZoom: Math.max(zoom, 15),
    });
  }, [
    map,
    tripId,
    centerLatitude,
    centerLongitude,
    zoom,
    placeCoordinates,
    isDesktop,
  ]);

  return (
    <div className={cn("flex h-full min-h-0 gap-2", className)}>
      {isDesktop && (
        <TripCard
          className="w-[clamp(280px,34%,380px)] shrink-0"
          map={map ?? undefined}
        />
      )}
      <div className="ck-glass relative min-w-0 flex-1 overflow-hidden">
        <MapContainer
          className="h-full w-full"
          style={{ zIndex: 0 }}
          center={[0, 0]}
          zoom={1}
          zoomAnimationThreshold={100}
          zoomControl={false}
          ref={setMap}
        >
          <TileLayer
            url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
            attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
          />
          {selectedTrip &&
            selectedTrip.places.map((place, i) => (
              <Marker
                key={place.id}
                position={[place.latitude, place.longitude]}
                title={place.name}
                icon={divIcon({
                  className: "bg-transparent",
                  html: `<div class="flex size-8 items-center justify-center rounded-full border-2 border-white bg-[#010507] text-sm font-semibold text-white shadow-lg">${i + 1}</div>`,
                  iconSize: [32, 32],
                  iconAnchor: [16, 16],
                })}
              >
                <Tooltip
                  className="place-tooltip"
                  direction="right"
                  offset={[14, 0]}
                  opacity={1}
                >
                  <PlaceCard
                    shouldShowCheckbox={false}
                    className="w-72 bg-white whitespace-normal"
                    place={place}
                  />
                </Tooltip>
              </Marker>
            ))}
        </MapContainer>
        {!isDesktop && map && (
          // Leaves room on the right for CopilotKit's fixed chat button.
          <div className="pointer-events-none absolute inset-x-4 bottom-4 z-[500] mr-[68px] flex items-end gap-2">
            <MobileTripCard map={map} className="pointer-events-auto" />
            <AddPlace map={map} compact className="pointer-events-auto" />
          </div>
        )}
      </div>
    </div>
  );
}
