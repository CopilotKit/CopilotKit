import { initialSuggestions } from "@/lib/initial-suggestions";
import { SearchForPlacesRow, SelectTripRow } from "@/components/TripToolRows";
import {
  useAgent,
  useConfigureSuggestions,
  useHumanInTheLoop,
  useRenderTool,
  ToolCallStatus,
} from "@copilotkit/react-core/v2";
import { createContext, useContext, useEffect, useMemo, useRef } from "react";
import type { ReactNode } from "react";
import { AddTrips, EditTrips, DeleteTrips } from "@/components/humanInTheLoop";
import {
  isAgentStateInitialized,
  normalizeAgentState,
  tripsSchema,
} from "@/lib/agent-state";
import type { Place, Trip } from "@/lib/types";
import { z } from "zod";

const deleteTripsSchema = z.object({
  trip_ids: z.array(z.string()).describe("The IDs of the trips to delete"),
});

type TripsContextType = {
  trips: Trip[];
  selectedTripId: string | null;
  selectedTrip?: Trip | null;
  setSelectedTripId: (trip_id: string | null) => void;
  addTrip: (trip: Trip) => void;
  updateTrip: (id: string, updatedTrip: Trip) => void;
  deleteTrip: (id: string) => void;
  addPlace: (tripId: string, place: Place) => void;
  updatePlace: (tripId: string, placeId: string, updatedPlace: Place) => void;
  deletePlace: (tripId: string, placeId: string) => void;
};

const TripsContext = createContext<TripsContextType | undefined>(undefined);

type DeleteTripsSnapshotProps = {
  args: Partial<{ trip_ids: string[] }>;
  status: ToolCallStatus;
  result?: string;
  respond?: (result: unknown) => Promise<void>;
  toolCallId: string;
  trips: Trip[];
  snapshots: Map<string, Trip[]>;
};

/** Copies the matched trips so later agent-state changes cannot alter a card. */
function copyMatchedTrips(
  trips: Trip[],
  tripIds: string[] | undefined,
): Trip[] {
  const requestedTripIds = new Set(tripIds);

  return trips
    .filter((trip) => requestedTripIds.has(trip.id))
    .map((trip) => ({
      ...trip,
      places: trip.places.map((place) => ({ ...place })),
    }));
}

/** Renders one delete call from its first complete, executable trip snapshot. */
function DeleteTripsSnapshot({
  args,
  status,
  result,
  respond,
  toolCallId,
  trips,
  snapshots,
}: DeleteTripsSnapshotProps) {
  const matchedTrips = useMemo(
    () => copyMatchedTrips(trips, args.trip_ids),
    [args.trip_ids, trips],
  );
  const snapshot = snapshots.get(toolCallId);

  useEffect(() => {
    if (
      status !== ToolCallStatus.Executing ||
      snapshot ||
      matchedTrips.length === 0
    ) {
      return;
    }

    snapshots.set(toolCallId, matchedTrips);
  }, [matchedTrips, snapshot, snapshots, status, toolCallId]);

  return (
    <DeleteTrips
      args={args}
      status={status}
      result={result}
      respond={respond}
      trips={snapshot ?? matchedTrips}
    />
  );
}

export const TripsProvider = ({ children }: { children: ReactNode }) => {
  const { agent, isReady } = useAgent({ agentId: "travel" });
  const state = normalizeAgentState(agent.state);
  // One immutable entry is retained per rendered delete call. Chat history
  // bounds the map, and unmounting this provider releases the whole history.
  const deleteTripsSnapshots = useRef(new Map<string, Trip[]>());

  useEffect(() => {
    if (!isReady) return;

    if (isAgentStateInitialized(agent.state)) return;

    agent.setState(normalizeAgentState(agent.state));
  }, [agent, agent.state, isReady]);

  useRenderTool(
    {
      name: "search_for_places",
      agentId: "travel",
      parameters: z.object({
        queries: z.array(z.string()).describe("The place searches to run"),
      }),
      render: ({ status, parameters, result }) => (
        <SearchForPlacesRow
          status={status}
          queries={parameters.queries ?? []}
          result={result}
          progress={state.search_progress ?? []}
        />
      ),
    },
    [state.search_progress],
  );

  useRenderTool(
    {
      name: "select_trip",
      agentId: "travel",
      parameters: z.object({
        trip_id: z.string().describe("The ID of the trip to select"),
      }),
      render: ({ status, parameters, result }) => (
        <SelectTripRow
          status={status}
          result={result}
          tripName={
            state.trips.find((trip) => trip.id === parameters.trip_id)?.name
          }
        />
      ),
    },
    [state.trips],
  );

  useConfigureSuggestions(initialSuggestions);

  useHumanInTheLoop({
    name: "add_trips",
    agentId: "travel",
    description: "Add some trips",
    parameters: tripsSchema,
    render: ({ args, status, result, respond }) => (
      <AddTrips args={args} status={status} result={result} respond={respond} />
    ),
  });

  useHumanInTheLoop(
    {
      name: "update_trips",
      agentId: "travel",
      description: "Update some trips",
      parameters: tripsSchema,
      render: ({ args, status, result, respond }) => (
        <EditTrips
          args={args}
          status={status}
          result={result}
          respond={respond}
          trips={state.trips}
        />
      ),
    },
    [state.trips],
  );

  useHumanInTheLoop(
    {
      name: "delete_trips",
      agentId: "travel",
      description: "Delete some trips",
      parameters: deleteTripsSchema,
      render: ({ args, status, result, respond, toolCallId }) => (
        <DeleteTripsSnapshot
          args={args}
          status={status}
          result={result}
          respond={respond}
          toolCallId={toolCallId}
          trips={state.trips}
          snapshots={deleteTripsSnapshots.current}
        />
      ),
    },
    [state.trips],
  );

  const selectedTrip = useMemo(() => {
    if (!state.selected_trip_id || !state.trips) return null;
    return state.trips.find((trip) => trip.id === state.selected_trip_id);
  }, [state.trips, state.selected_trip_id]);

  /*
   * Helper functions for trips
   */
  const addTrip = (trip: Trip) => {
    const currentState = normalizeAgentState(agent.state);
    agent.setState({
      ...currentState,
      trips: [...currentState.trips, trip],
    });
  };

  const updateTrip = (id: string, updatedTrip: Trip) => {
    const currentState = normalizeAgentState(agent.state);
    agent.setState({
      ...currentState,
      trips: currentState.trips.map((trip) =>
        trip.id === id ? updatedTrip : trip,
      ),
    });
  };

  const deleteTrip = (id: string) => {
    const currentState = normalizeAgentState(agent.state);
    agent.setState({
      ...currentState,
      trips: currentState.trips.filter((trip) => trip.id !== id),
      selected_trip_id:
        currentState.selected_trip_id === id
          ? null
          : currentState.selected_trip_id,
    });
  };

  const setSelectedTripId = (trip_id: string | null) => {
    agent.setState({
      ...normalizeAgentState(agent.state),
      selected_trip_id: trip_id,
    });
  };

  /*
   * Helper functions for places
   */
  const updatePlace = (
    tripId: string,
    placeId: string,
    updatedPlace: Place,
  ) => {
    const currentState = normalizeAgentState(agent.state);
    agent.setState({
      ...currentState,
      trips: currentState.trips.map((trip) =>
        trip.id === tripId
          ? {
              ...trip,
              places: trip.places.map((place) =>
                place.id === placeId ? updatedPlace : place,
              ),
            }
          : trip,
      ),
    });
  };

  const addPlace = (tripId: string, place: Place) => {
    const currentState = normalizeAgentState(agent.state);
    agent.setState({
      ...currentState,
      trips: currentState.trips.map((trip) =>
        trip.id === tripId
          ? { ...trip, places: [...trip.places, place] }
          : trip,
      ),
    });
  };

  const deletePlace = (tripId: string, placeId: string) => {
    const currentState = normalizeAgentState(agent.state);
    agent.setState({
      ...currentState,
      trips: currentState.trips.map((trip) =>
        trip.id === tripId
          ? {
              ...trip,
              places: trip.places.filter((place) => place.id !== placeId),
            }
          : trip,
      ),
    });
  };

  return (
    <TripsContext.Provider
      value={{
        trips: state.trips,
        selectedTripId: state.selected_trip_id,
        selectedTrip,
        setSelectedTripId,
        addTrip,
        updateTrip,
        deleteTrip,
        addPlace,
        updatePlace,
        deletePlace,
      }}
    >
      {children}
    </TripsContext.Provider>
  );
};

export const useTrips = () => {
  const context = useContext(TripsContext);
  if (context === undefined) {
    throw new Error("useTrips must be used within a TripsProvider");
  }
  return context;
};
