import "@angular/compiler";
import {
  Component,
  computed,
  effect,
  inject,
  provideZonelessChangeDetection,
  signal,
} from "@angular/core";
import { bootstrapApplication } from "@angular/platform-browser";
import {
  CopilotKit,
  injectAgentStore,
  provideCopilotKit,
} from "@copilotkit/angular";
import {
  getIntelligenceRunHistory,
  mergeIntelligenceRunHistoryMessages,
} from "@copilotkit/core";
import type { IntelligenceRunHistorySnapshot } from "@copilotkit/core";

@Component({
  selector: "saved-thread",
  standalone: true,
  template: `
    @if (page()?.hasOlder) {
      <button (click)="earlier()">
        {{
          page()?.loadingOlder
            ? "Loading"
            : page()?.olderError
              ? "Retry"
              : "Earlier"
        }}
      </button>
    }
    @if (page()?.negotiated && !page()?.hasOlder) {
      <p>Start of conversation</p>
    }
    @if (page()?.olderError) {
      <p role="alert">{{ page()?.olderError?.message }}</p>
    }
    <ol>
      @for (message of messages(); track message.id) {
        <li>{{ message.id }}</li>
      }
    </ol>
  `,
})
class SavedThread {
  readonly sdk = inject(CopilotKit);
  readonly state = injectAgentStore("default");
  readonly page = signal<IntelligenceRunHistorySnapshot | null>(null);
  readonly messages = computed(() =>
    mergeIntelligenceRunHistoryMessages(
      this.page()?.olderMessages ?? [],
      this.state().messages(),
    ),
  );

  constructor() {
    effect((cleanup) => {
      if (this.sdk.runtimeConnectionStatus() !== "connected") return;
      const agent = this.state().agent;
      agent.threadId =
        new URLSearchParams(location.search).get("thread") ??
        "history-browser-thread";
      const history = getIntelligenceRunHistory(agent);
      const subscription = history?.subscribe(() =>
        this.page.set(history.getSnapshot()),
      );
      this.page.set(history?.getSnapshot() ?? null);
      this.sdk.core
        .connectAgent({ agent, intelligenceRunHistory: "paged" })
        .catch(console.error);
      cleanup(() => {
        subscription?.();
        agent.detachActiveRun().catch(console.error);
      });
    });
  }
  earlier() {
    return getIntelligenceRunHistory(this.state().agent)
      ?.loadOlder()
      .catch(() => {});
  }
}

bootstrapApplication(SavedThread, {
  providers: [
    provideZonelessChangeDetection(),
    provideCopilotKit({ runtimeUrl: location.origin }),
  ],
})
  .then((app) =>
    document
      .getElementById("close-view")
      ?.addEventListener("click", () => app.destroy()),
  )
  .catch(console.error);
