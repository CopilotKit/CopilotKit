/** The runtime's id for the ADK research agent. */
export const AGENT_ID = "research";

/** The runtime's id for the plain A2UI agent of the `/a2ui-client` page. */
export const A2UI_BASIC_AGENT_ID = "a2ui-basic";

/** The state the ADK agent keeps for a thread. */
export interface DeskAgentState {
  /** Picked by the agent from the first question; see `thread-icons.tsx`. */
  icon?: string;
  /** The model that answered the latest run. */
  model?: string;
}
