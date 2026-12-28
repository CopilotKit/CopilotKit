<script lang="ts">
  import type { AbstractAgent } from "@ag-ui/client";
  import type { Message } from "@ag-ui/core";
  import CopilotKitProvider from "../../providers/CopilotKitProvider.svelte";
  import CopilotChat from "../../components/chat/CopilotChat.svelte";
  import AgentProbe from "./chat-shared-agent-probe.svelte";

  let { onAgent }: { onAgent?: (agent: unknown) => void } = $props();

  class TestAgent {
    agentId = "default";
    messages: Message[] = [
      { id: "seed-1", role: "assistant", content: "Seeded reply" },
    ];
    state: Record<string, unknown> = { seeded: true };
    isRunning = false;
    threadId?: string;
    setMessagesCalls: Message[][] = [];
    detachCalls = 0;

    clone() {
      return new TestAgent();
    }

    setMessages(messages: Message[]) {
      this.setMessagesCalls.push(messages);
      this.messages = messages;
    }
    setState(state: Record<string, unknown>) {
      this.state = state;
    }
    async detachActiveRun() {
      this.detachCalls += 1;
    }
    subscribe() {
      return { unsubscribe() {} };
    }
  }

  const shared = new TestAgent();
  // svelte-ignore state_referenced_locally
  onAgent?.(shared);
  const agents = { default: shared as unknown as AbstractAgent };
  let threadId = $state("thread-a");
</script>

<button data-testid="switch-thread" onclick={() => (threadId = "thread-b")}>switch</button>
<CopilotKitProvider runtimeUrl="https://runtime.test" selfManagedAgents={agents}>
  <AgentProbe />
  <CopilotChat {threadId} welcomeScreen={false} />
</CopilotKitProvider>
