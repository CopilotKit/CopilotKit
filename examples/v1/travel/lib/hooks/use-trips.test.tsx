/** @vitest-environment jsdom */

import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoot } from "react-dom/client";
import type { ReactElement } from "react";
import { expect, test, vi } from "vitest";
import { defaultTrips } from "../types";
import type { AgentState } from "../types";

type ToolRenderer = (props: {
  name: string;
  toolCallId: string;
  parameters: Record<string, unknown>;
  status: "inProgress" | "executing" | "complete";
  result: string | undefined;
}) => ReactElement;

type DeleteRenderer = (props: {
  name: string;
  toolCallId: string;
  args: { trip_ids: string[] };
  status: "executing" | "complete";
  result: string | undefined;
  respond: ((result: unknown) => Promise<void>) | undefined;
}) => ReactElement;

type HumanInTheLoopTool = {
  name: string;
  render: DeleteRenderer;
};

const hookMocks = vi.hoisted(() => ({
  renderTool:
    vi.fn<
      (
        tool: { name: string; render: ToolRenderer },
        dependencies: unknown[],
      ) => void
    >(),
  humanInTheLoop:
    vi.fn<
      (tool: HumanInTheLoopTool, dependencies?: readonly unknown[]) => void
    >(),
  setState: vi.fn(),
  useAgent: vi.fn(),
}));

vi.mock("@copilotkit/react-core/v2", () => ({
  ToolCallStatus: { Complete: "complete", Executing: "executing" },
  UseAgentUpdate: { OnRunStatusChanged: "OnRunStatusChanged" },
  useAgent: hookMocks.useAgent,
  useConfigureSuggestions: vi.fn(),
  useHumanInTheLoop: hookMocks.humanInTheLoop,
  useRenderTool: hookMocks.renderTool,
}));

vi.mock("@/components/SearchProgress", () => ({
  SearchProgress: ({
    progress,
  }: {
    progress: Array<{ query: string; done: boolean }>;
  }) => <div>{progress.map(({ query }) => query).join(", ")}</div>,
}));

vi.mock("@/components/PlaceCard", () => ({
  PlaceCard: ({
    place,
  }: {
    place: {
      name: string;
      address: string;
      description: string | null;
    };
  }) => (
    <article aria-label={`${place.name} details`}>
      <h3>{place.name}</h3>
      <p>{place.address}</p>
      <p>{place.description}</p>
    </article>
  ),
}));

vi.mock("@/components/humanInTheLoop/ActionButtons", () => ({
  ActionButtons: () => (
    <div data-delete-trip-actions>
      <button type="button">Cancel</button>
      <button type="button">Delete</button>
    </div>
  ),
}));

import { TripsProvider, useTrips } from "./use-trips";

function renderTripsProvider(state: AgentState, { isRunning = false } = {}) {
  vi.clearAllMocks();
  let tripsContext: ReturnType<typeof useTrips> | undefined;

  hookMocks.useAgent.mockReturnValue({
    agent: {
      state,
      setState: hookMocks.setState,
      isRunning,
    },
    isReady: false,
  });

  function TripsContextReader() {
    tripsContext = useTrips();
    return null;
  }

  renderToStaticMarkup(
    <TripsProvider>
      <TripsContextReader />
    </TripsProvider>,
  );

  if (!tripsContext) {
    throw new Error("Trips context was not rendered");
  }

  return tripsContext;
}

function setupMountedTripsProvider(initialState: AgentState) {
  vi.clearAllMocks();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

  const providerContainer = document.createElement("div");
  const toolContainer = document.createElement("div");
  const providerRoot = createRoot(providerContainer);
  const toolRoot = createRoot(toolContainer);
  const agent = {
    state: initialState,
    setState: hookMocks.setState,
  };

  hookMocks.useAgent.mockImplementation(() => ({ agent, isReady: false }));

  function TripsContextReader() {
    useTrips();
    return null;
  }

  function renderProvider() {
    act(() => {
      providerRoot.render(
        <TripsProvider>
          <TripsContextReader />
        </TripsProvider>,
      );
    });
  }

  function getDeleteRenderer() {
    const registration = hookMocks.humanInTheLoop.mock.calls
      .map(([tool]) => tool)
      .filter(({ name }) => name === "delete_trips")
      .at(-1);

    if (!registration) {
      throw new Error("Delete trips tool was not registered");
    }

    return registration.render;
  }

  function renderDeleteTool({
    toolCallId,
    tripIds,
    status,
  }: {
    toolCallId: string;
    tripIds: string[];
    status: "executing" | "complete";
  }) {
    const DeleteToolRenderer = getDeleteRenderer();

    act(() => {
      toolRoot.render(
        <DeleteToolRenderer
          name="delete_trips"
          toolCallId={toolCallId}
          args={{ trip_ids: tripIds }}
          status={status}
          result={status === "complete" ? "SEND" : undefined}
          respond={status === "executing" ? async () => {} : undefined}
        />,
      );
    });

    return toolContainer.innerHTML;
  }

  renderProvider();

  return {
    renderDeleteTool,
    updateState(state: AgentState) {
      agent.state = state;
      renderProvider();
    },
    teardown() {
      act(() => {
        toolRoot.unmount();
        providerRoot.unmount();
      });
      Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: false });
    },
  };
}

/** Renders one call of a registered render-tool, as the chat would. */
function renderToolCall(
  name: string,
  props: {
    parameters: Record<string, unknown>;
    status: "inProgress" | "complete";
    result?: string;
  },
): string {
  const registration = hookMocks.renderTool.mock.calls
    .map(([tool]) => tool)
    .filter((tool) => tool.name === name)
    .at(-1);
  if (!registration) {
    throw new Error(`${name} was not registered`);
  }
  const Renderer = registration.render;
  return renderToStaticMarkup(
    <Renderer
      name={name}
      toolCallId={`${name}-call`}
      result={undefined}
      {...props}
    />,
  );
}

test("shows current search progress only for the active tool call", () => {
  renderTripsProvider(
    {
      trips: [],
      selected_trip_id: null,
      search_progress: [{ query: "current search", done: false }],
    },
    { isRunning: true },
  );

  // search_for_places runs on the agent, so a live call is "inProgress".
  const activeCall = renderToolCall("search_for_places", {
    parameters: { queries: ["current search"] },
    status: "inProgress",
  });
  const historicalCall = renderToolCall("search_for_places", {
    parameters: { queries: ["old search"] },
    status: "complete",
    result: "[]",
  });

  expect(activeCall).toContain("Searching for places");
  expect(activeCall).toContain("current search");
  expect(historicalCall).not.toContain("current search");
});

test("says a search did not finish once the run ends without its result", () => {
  renderTripsProvider({
    trips: [],
    selected_trip_id: null,
    search_progress: [{ query: "stale search", done: false }],
  });

  const call = renderToolCall("search_for_places", {
    parameters: { queries: ["parks"] },
    status: "inProgress",
  });

  expect(call).toContain("Place search did not finish");
  expect(call).toContain('data-tool-state="failed"');
  expect(call).not.toContain("stale search");
});

test("shows a stopped search as stopped, not as searched", () => {
  renderTripsProvider({ trips: [], selected_trip_id: null });

  const call = renderToolCall("search_for_places", {
    parameters: { queries: ["parks"] },
    status: "complete",
    result: JSON.stringify({ status: "stopped" }),
  });

  expect(call).toContain("Search stopped");
  expect(call).toContain('data-tool-state="stopped"');
  expect(call).not.toContain("Searched for places");
});

test("shows the places found and the queries that failed", () => {
  renderTripsProvider({ trips: [], selected_trip_id: null });

  const call = renderToolCall("search_for_places", {
    parameters: { queries: ["parks", "museums"] },
    status: "complete",
    result: [
      "Some searches failed: 'museums': the Places API could not be reached (ConnectError)",
      'Added the following search results: [{"id":"a"}]',
    ].join("\n"),
  });

  expect(call).toContain("Found 1 place");
  expect(call).toContain(
    "Some searches failed: &#x27;museums&#x27;: the Places API could not be reached (ConnectError).",
  );
});

test("says opening a trip did not finish once the run ends without a result", () => {
  const trip = defaultTrips[0];
  renderTripsProvider({ trips: [trip], selected_trip_id: null });

  const call = renderToolCall("select_trip", {
    parameters: { trip_id: trip.id },
    status: "inProgress",
  });

  expect(call).toContain("Did not finish opening");
  expect(call).toContain(trip.name);
});

test("shows the outcome of a finished select_trip call", () => {
  const trip = defaultTrips[0];
  renderTripsProvider({ trips: [trip], selected_trip_id: null });

  const opened = renderToolCall("select_trip", {
    parameters: { trip_id: trip.id },
    status: "complete",
    result: "Trip selected.",
  });
  const stopped = renderToolCall("select_trip", {
    parameters: { trip_id: trip.id },
    status: "complete",
    result: JSON.stringify({ status: "stopped" }),
  });

  expect(opened).toContain("Opened");
  expect(stopped).toContain("Stopped before opening");
  expect(stopped).not.toContain(">Opened<");
});

test("keeps completed delete details after live agent state removes the trip", () => {
  const trip = defaultTrips[0];
  const setup = setupMountedTripsProvider({
    trips: [trip],
    selected_trip_id: trip.id,
  });

  try {
    const executingCall = setup.renderDeleteTool({
      toolCallId: "delete-trip",
      tripIds: [trip.id],
      status: "executing",
    });

    expect(executingCall).toContain("data-delete-trip-actions");
    expect(executingCall).toContain(">Delete</button>");
    expect(executingCall).toContain(">Cancel</button>");

    setup.updateState({ trips: [], selected_trip_id: null });

    const completedCall = setup.renderDeleteTool({
      toolCallId: "delete-trip",
      tripIds: [trip.id],
      status: "complete",
    });

    expect(completedCall).toContain(trip.name);
    expect(completedCall).toContain(trip.places[0].name);
    expect(completedCall).toContain(trip.places[0].address);
    expect(completedCall).toContain(trip.places[0].description);
    expect(completedCall).not.toContain("data-delete-trip-actions");
    expect(completedCall).not.toContain(">Delete</button>");
    expect(completedCall).not.toContain(">Cancel</button>");
  } finally {
    setup.teardown();
  }
});

test("keeps concurrent delete-call snapshots isolated by tool call ID", () => {
  const firstTrip = defaultTrips[0];
  const secondTrip = defaultTrips[1];
  const setup = setupMountedTripsProvider({
    trips: [firstTrip, secondTrip],
    selected_trip_id: firstTrip.id,
  });

  try {
    setup.renderDeleteTool({
      toolCallId: "delete-first-trip",
      tripIds: [firstTrip.id],
      status: "executing",
    });
    setup.renderDeleteTool({
      toolCallId: "delete-second-trip",
      tripIds: [secondTrip.id],
      status: "executing",
    });
    setup.updateState({ trips: [], selected_trip_id: null });

    const completedFirstCall = setup.renderDeleteTool({
      toolCallId: "delete-first-trip",
      tripIds: [firstTrip.id],
      status: "complete",
    });
    const completedSecondCall = setup.renderDeleteTool({
      toolCallId: "delete-second-trip",
      tripIds: [secondTrip.id],
      status: "complete",
    });

    expect(completedFirstCall).toContain(firstTrip.name);
    expect(completedFirstCall).not.toContain(secondTrip.name);
    expect(completedSecondCall).toContain(secondTrip.name);
    expect(completedSecondCall).not.toContain(firstTrip.name);
  } finally {
    setup.teardown();
  }
});

test("clears the selection when deleting the selected trip", () => {
  const trips = renderTripsProvider({
    trips: defaultTrips,
    selected_trip_id: defaultTrips[0].id,
  });

  trips.deleteTrip(defaultTrips[0].id);

  expect(hookMocks.setState).toHaveBeenCalledWith({
    trips: [defaultTrips[1]],
    selected_trip_id: null,
    search_progress: undefined,
  });
});

test("keeps the selection when deleting a different trip", () => {
  const trips = renderTripsProvider({
    trips: defaultTrips,
    selected_trip_id: defaultTrips[0].id,
  });

  trips.deleteTrip(defaultTrips[1].id);

  expect(hookMocks.setState).toHaveBeenCalledWith({
    trips: [defaultTrips[0]],
    selected_trip_id: defaultTrips[0].id,
    search_progress: undefined,
  });
});
