/**
 * Added to a search failure that lasts the whole conversation, such as a
 * server with no Tavily key. The model reads the tool's error, and without
 * this it tries the same search again on each of its remaining steps. The chat
 * row leaves this sentence out, since it is meant for the model.
 */
export const SEARCH_NO_RETRY =
  "Do not call searchInternet again in this conversation; answer from the dashboard data instead.";
