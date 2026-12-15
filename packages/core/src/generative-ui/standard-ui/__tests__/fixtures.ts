// Test fixtures for the Standard UI binding, bridge and session: a small
// generative UI, a scripted agent, and Standard UI documents.
import { AbstractAgent, EventType } from "@ag-ui/client";
import type { BaseEvent, RunAgentInput } from "@ag-ui/client";
import { createGenerativeUI } from "@copilotkit/shared/generative-ui";
import type { CoreDocument } from "@standard_ui/client";
import { Observable } from "rxjs";
import { z } from "zod";
import type { ManagedSurface } from "../../surface-manager";

const Noop = () => null;

/** The app UI: a Column with child slots and a Text with a `text` prop. */
export const ui = createGenerativeUI({
  id: "app",
  components: {
    Column: { component: Noop, slots: { children: "multiple" } },
    Button: {
      component: Noop,
      props: z.object({ checks: z.array(z.unknown()).optional() }),
      events: { onClick: { parameters: z.object({}) } },
    },
    Text: { component: Noop, props: z.object({ text: z.string() }) },
  },
});

/** A document with a Column root and one Text child, `title`. */
export function titleDocument(text: string): CoreDocument {
  return {
    root: "root",
    components: {
      root: { type: "Column", children: ["title"] },
      title: { type: "Text", props: { text } },
    },
  };
}

/** The `standard-ui` activity content of a new surface. */
export function activityContent(surfaceId: string, text: string) {
  return {
    standardUI: "0.1",
    surfaceId,
    catalog: { id: "app" },
    target: "chat",
    status: "streaming",
    rev: 0,
    document: titleDocument(text),
    data: {},
    options: { syncData: "always" },
  };
}

/** The events of the next run, after RUN_STARTED. */
type Script = (input: RunAgentInput) => BaseEvent[];

/**
 * An agent that records the input of each run and emits RUN_STARTED, the
 * events of its script, then RUN_FINISHED. With `failing`, a run errors
 * before RUN_STARTED, as a failed request does.
 */
export class ScriptedAgent extends AbstractAgent {
  readonly runs: RunAgentInput[] = [];
  script: Script = () => [];
  failing = false;

  constructor() {
    super({ agentId: "chat", threadId: "t1" });
  }

  run(input: RunAgentInput) {
    this.runs.push(input);
    const failing = this.failing;
    const events = this.script(input);
    return new Observable<BaseEvent>((subscriber) => {
      if (failing) {
        subscriber.error(new Error("network down"));
        return;
      }
      subscriber.next({
        type: EventType.RUN_STARTED,
        threadId: input.threadId,
        runId: input.runId,
      });
      for (const event of events) subscriber.next(event);
      subscriber.next({
        type: EventType.RUN_FINISHED,
        threadId: input.threadId,
        runId: input.runId,
      });
      subscriber.complete();
    });
  }
}

/** The `text` prop of a component of a manager surface. */
export function textOf(surface: ManagedSurface | undefined, id: string) {
  return surface?.model.componentsModel.get(id)?.properties.text;
}
