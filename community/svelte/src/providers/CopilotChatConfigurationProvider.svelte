<script lang="ts">
  import type { Snippet } from "svelte";
  import { DEFAULT_AGENT_ID } from "@copilotkit/shared";
  import {
    ChatConfig,
    setChatConfig,
  } from "../components/chat/chat-config-context.svelte";

  interface Props {
    /**
     * Agent every descendant chat surface reads. Defaults to the platform
     * default agent.
     */
    agentId?: string;
    /**
     * Controlled thread id. When omitted the configuration mints a fresh
     * thread id and exposes `setActiveThreadId`/`startNewThread` so a threads
     * drawer can switch threads without host wiring.
     */
    threadId?: string;
    /** Label overrides for descendant chat surfaces. */
    labels?: Record<string, string>;
    children: Snippet;
  }

  let {
    agentId = DEFAULT_AGENT_ID,
    threadId,
    labels = {},
    children,
  }: Props = $props();

  // svelte-ignore state_referenced_locally
  const config = new ChatConfig(
    agentId,
    threadId ?? crypto.randomUUID(),
    threadId !== undefined,
    { threadIdControlled: threadId !== undefined },
  );

  setChatConfig(config);

  $effect(() => {
    config.agentId = agentId;
  });

  $effect(() => {
    config.labels = labels;
  });

  $effect(() => {
    if (threadId === undefined) {
      config.releaseControlledThreadId();
    } else {
      config.setControlledThreadId(threadId);
    }
  });
</script>

{@render children()}
