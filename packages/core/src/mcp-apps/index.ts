// The ESM-only MCP Apps host. Keep eager activity registration in ./activity
// so loading core or a frontend provider does not load the ext-apps bridge.

export * from "./constants";
export * from "./content-schema";
export * from "./display-mode";
export * from "./sandbox";
export * from "./request-queue";
export * from "./follow-up";
export * from "./model-context";
export * from "./session";
// Test hook for the adapters: the fullscreen gate keeps page-wide state.
export { ɵresetFullscreenGate } from "./fullscreen-gate";
