import { useCallback } from "react";
import { ɵisRuntimeReady } from "@copilotkit/core";
import type { CopilotKitCoreRuntimeConnectionStatus } from "@copilotkit/core";
import { useCopilotKit } from "../context";

export interface UseRuntimeConnectionResult {
  /** The status of the connection to the runtime. */
  status: CopilotKitCoreRuntimeConnectionStatus;
  /**
   * Whether the runtime handshake is over, so the agent list is final. `true`
   * when the runtime answered, and when the provider has no `runtimeUrl`.
   */
  isReady: boolean;
  /**
   * Connect to the runtime again with the current url. Resolves when the
   * attempt ends and does not reject: read `status` for the result.
   */
  reconnect: () => Promise<void>;
}

/**
 * Reads the connection to the runtime, without naming an agent.
 *
 * Use it to wait for the runtime before you render, and to offer a "Retry"
 * action after the connection failed. Unlike `useAgent().isReady`, it does not
 * resolve an agent, so it does not throw when the runtime is up and has no
 * agent with the id you would ask for.
 *
 * The component re-renders when the status changes.
 *
 * @example
 * ```tsx
 * function Chat() {
 *   const { status, isReady, reconnect } = useRuntimeConnection();
 *
 *   if (status === CopilotKitCoreRuntimeConnectionStatus.Error) {
 *     return <button onClick={() => reconnect()}>Retry</button>;
 *   }
 *   if (!isReady) return <Spinner />;
 *   return <CopilotChat />;
 * }
 * ```
 */
export function useRuntimeConnection(): UseRuntimeConnectionResult {
  // `useCopilotKit` re-renders this component on a status change.
  const { copilotkit } = useCopilotKit();
  const reconnect = useCallback(() => copilotkit.reconnect(), [copilotkit]);

  return {
    status: copilotkit.runtimeConnectionStatus,
    isReady: ɵisRuntimeReady(copilotkit),
    reconnect,
  };
}
