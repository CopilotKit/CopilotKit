import {
  createApp,
  computed,
  defineComponent,
  h,
  ref,
  shallowRef,
  watch,
} from "vue";
import {
  CopilotKitProvider,
  useAgent,
  useCopilotKit,
} from "@copilotkit/vue/v2";
import {
  getIntelligenceRunHistory,
  mergeIntelligenceRunHistoryMessages,
} from "@copilotkit/core";
import type { IntelligenceRunHistorySnapshot } from "@copilotkit/core";

const SavedThread = defineComponent({
  setup() {
    const { copilotkit } = useCopilotKit();
    const threadId = ref(
      new URLSearchParams(location.search).get("thread") ??
        "history-browser-thread",
    );
    const { agent } = useAgent({
      agentId: "history-view",
      runtimeAgentId: "default",
      threadId,
    });
    const page = shallowRef<IntelligenceRunHistorySnapshot | undefined>();
    watch(
      [() => agent.value, threadId],
      ([current], _, cleanup) => {
        if (!current) return;
        const history = getIntelligenceRunHistory(current);
        const stop = history?.subscribe(() => {
          page.value = history.getSnapshot();
        });
        page.value = history?.getSnapshot();
        copilotkit.value
          .connectAgent({ agent: current, intelligenceRunHistory: "paged" })
          .catch(console.error);
        cleanup(() => {
          stop?.();
          current.detachActiveRun().catch(console.error);
        });
      },
      { immediate: true },
    );
    const messages = computed(() =>
      mergeIntelligenceRunHistoryMessages(
        page.value?.olderMessages ?? [],
        agent.value?.messages ?? [],
      ),
    );
    return () =>
      h("section", [
        h(
          "button",
          { onClick: () => (threadId.value = "second-history-thread") },
          "Switch thread",
        ),
        page.value?.hasOlder
          ? h(
              "button",
              {
                onClick: () =>
                  agent.value &&
                  getIntelligenceRunHistory(agent.value)
                    ?.loadOlder()
                    .catch(() => {}),
              },
              page.value.loadingOlder
                ? "Loading"
                : page.value.olderError
                  ? "Retry"
                  : "Earlier",
            )
          : null,
        page.value?.negotiated && !page.value.hasOlder
          ? h("p", "Start of conversation")
          : null,
        page.value?.olderError
          ? h("p", { role: "alert" }, page.value.olderError.message)
          : null,
        h(
          "ol",
          messages.value.map((m) => h("li", { key: m.id }, m.id)),
        ),
      ]);
  },
});
const app = createApp({
  render: () =>
    h(
      CopilotKitProvider,
      { runtimeUrl: location.origin },
      { default: () => h(SavedThread) },
    ),
});
app.mount("#root");
document
  .getElementById("close-view")
  ?.addEventListener("click", () => app.unmount());
