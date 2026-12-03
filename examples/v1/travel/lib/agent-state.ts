import { z } from "zod";
import { defaultTrips } from "./types";
import type { AgentState } from "./types";

export const placeSchema = z.object({
  id: z.string().describe("The place ID"),
  name: z.string().describe("The place name"),
  address: z.string().describe("The place address"),
  latitude: z.number().describe("The place latitude"),
  longitude: z.number().describe("The place longitude"),
  rating: z.number().describe("The place rating"),
  description: z.string().nullable().describe("A short place description"),
});

export const tripSchema = z.object({
  id: z.string().describe("The trip ID"),
  name: z.string().describe("The trip name"),
  center_latitude: z.number().describe("The map center latitude"),
  center_longitude: z.number().describe("The map center longitude"),
  zoom: z.number().describe("The map zoom level"),
  places: z.array(placeSchema).describe("Places included in the trip"),
});

export const tripsSchema = z.object({
  trips: z.array(tripSchema).describe("The trips to review"),
});

const agentTripsSchema = tripsSchema.shape.trips;
const repairableTripSchema = tripSchema.extend({
  places: z.array(z.unknown()),
});
const repairablePlaceSchema = placeSchema.extend({
  description: z.string().nullable().default(null),
});

/** Keeps valid user trips and repairs or drops only malformed places. */
function normalizeTrips(value: unknown): AgentState["trips"] {
  if (value === undefined) return defaultTrips;
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const trip = repairableTripSchema.safeParse(entry);
    if (!trip.success) return [];
    const places = trip.data.places.flatMap((placeEntry) => {
      const place = repairablePlaceSchema.safeParse(placeEntry);
      return place.success ? [place.data] : [];
    });
    return [{ ...trip.data, places }];
  });
}

const selectedTripIdSchema = z.string().nullable();
const searchProgressSchema = z.array(
  z.object({
    query: z.string(),
    done: z.boolean(),
    failed: z.boolean().optional(),
  }),
);
const initializedAgentStateSchema = z.object({
  trips: agentTripsSchema,
  selected_trip_id: selectedTripIdSchema,
  search_progress: searchProgressSchema.optional(),
});

/**
 * Checks whether the agent state contains safe UI values and a valid selection.
 */
export function isAgentStateInitialized(value: unknown): boolean {
  const state = initializedAgentStateSchema.safeParse(value);

  if (!state.success) return false;
  if (state.data.selected_trip_id === null) return true;

  return state.data.trips.some(
    (trip) => trip.id === state.data.selected_trip_id,
  );
}

/**
 * Fills missing agent state and selects the first normalized trip when needed.
 */
export function normalizeAgentState(value: unknown): AgentState {
  const state =
    value !== null && typeof value === "object"
      ? (value as Partial<AgentState>)
      : {};
  const selectedTripId = selectedTripIdSchema.safeParse(state.selected_trip_id);
  const searchProgress = searchProgressSchema.safeParse(state.search_progress);
  const normalizedTrips = normalizeTrips(state.trips);
  const parsedSelectedTripId =
    selectedTripId.success && state.selected_trip_id !== undefined
      ? selectedTripId.data
      : undefined;
  const normalizedSelectedTripId =
    parsedSelectedTripId === null
      ? null
      : parsedSelectedTripId !== undefined &&
          normalizedTrips.some((trip) => trip.id === parsedSelectedTripId)
        ? parsedSelectedTripId
        : (normalizedTrips[0]?.id ?? null);

  return {
    ...state,
    trips: normalizedTrips,
    selected_trip_id: normalizedSelectedTripId,
    search_progress: searchProgress.success ? searchProgress.data : undefined,
  };
}
