import { randomUUID } from "node:crypto";
import type {
  AbstractAgent,
  BaseEvent,
  RunAgentInput,
  RunStartedEvent,
} from "@ag-ui/client";
import { EventType } from "@ag-ui/client";
import { createRunEventFinalizer, logger } from "@copilotkit/shared";
import type { CopilotIntelligenceRuntimeLike } from "../../core/runtime";
import type { ThreadSummary } from "../../intelligence-platform/client";
import {
  HttpThreadClient,
  httpThreadError,
} from "../../intelligence-platform/http-threads";
import type { WriteAccess } from "../../intelligence-platform/http-threads";
import { prepareThreadInput } from "./prepare-thread-input";
import type { AgentRunnerRunRequest } from "../../runner/agent-runner";

import {
  commitHttpBatch,
  takeHttpBatch,
  HTTP_EVENT_BATCH_COUNT,
} from "../../runner/http-event-batches";
import type { SizedHttpEvent } from "../../runner/http-event-batches";
const BATCH_DELAY_MS = 5;
const STOP_POLL_MS = 1_000;
const MAX_PENDING = 50_000;

/** A rotation and any append using the previous proof must never overlap. */
class RunLease {
  private previous: Promise<unknown> = Promise.resolve();
  constructor(
    private client: HttpThreadClient,
    private runId: string,
    private access: WriteAccess,
  ) {}
  get expiresAt() {
    return Math.min(
      Date.parse(this.access.proofExpiresAt),
      Date.parse(this.access.leaseExpiresAt),
    );
  }
  use<T>(operation: (access: WriteAccess) => Promise<T>): Promise<T> {
    const next = this.previous.then(async () => {
      if (this.expiresAt - Date.now() < 10_000) {
        this.access = (await this.client.renew(this.runId, this.access)).data;
      }
      return operation(this.access);
    });
    this.previous = next.catch(() => undefined);
    return next;
  }
  renewIfDue() {
    return this.use(() => Promise.resolve());
  }
}

/** Keep one ordered HTTP writer per admitted run. A browser disconnect does not own its lifetime. */
async function deliverRun(
  client: HttpThreadClient,
  lease: RunLease,
  request: AgentRunnerRunRequest,
) {
  const { threadId, agent, input } = request;
  const { runId } = input;
  const finalizer = createRunEventFinalizer();
  let sequence = 0;
  let started = false;
  let terminal = false;
  let stopped = false;
  let done = false;
  const queue: SizedHttpEvent[] = [];
  let writing: Promise<void> | undefined;
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let failure: unknown;
  const controller = new AbortController();
  let interrupt!: () => void;
  const interrupted = new Promise<void>((ok) => {
    interrupt = ok;
  });
  function cancelAgent() {
    interrupt();
    try {
      agent.abortRun();
    } catch {
      /* The agent may already have closed its stream. */
    }
    // Custom AG-UI agents can inherit a no-op abortRun. Detach the runtime's subscription as well.
    agent.detachActiveRun().catch(() => undefined);
  }
  function fail(error: unknown) {
    failure = error;
    cancelAgent();
  }
  function flush(): Promise<void> {
    clearTimeout(flushTimer);
    flushTimer = undefined;
    if (writing) return writing;
    writing = (async () => {
      while (queue.length) {
        const persisted = await commitHttpBatch(
          takeHttpBatch(queue),
          async (batch) => {
            const answer = await lease.use((access) =>
              client.append(runId, batch, access.proof),
            );
            const first = batch[0].raw.metadata.cpki_event_seq;
            if (
              answer.data.firstEventSeq !== first ||
              answer.data.lastEventSeq !== first + batch.length - 1
            )
              throw new Error("Unexpected durable event sequence");
          },
        );
        if (!persisted) {
          terminal = true;
          queue.length = 0;
          cancelAgent();
          return;
        }
      }
    })()
      .catch(fail)
      .finally(() => {
        writing = undefined;
      });
    return writing;
  }
  function emit(event: BaseEvent) {
    if (failure || terminal) return;
    if (queue.length >= MAX_PENDING) {
      fail(new Error("HTTP Thread event queue is full"));
      return;
    }
    started = true;
    terminal =
      event.type === EventType.RUN_FINISHED ||
      event.type === EventType.RUN_ERROR;
    const eventId = randomUUID();
    const raw = {
      ...event,
      threadId,
      runId,
      thread_id: threadId,
      run_id: runId,
      metadata: {
        ...(event as BaseEvent & { metadata?: object }).metadata,
        cpki_event_id: eventId,
        cpki_event_seq: ++sequence,
      },
    };
    finalizer.observe(raw);
    const frame = { eventId, raw };
    queue.push({ frame, bytes: Buffer.byteLength(JSON.stringify(frame)) });
    if (queue.length >= HTTP_EVENT_BATCH_COUNT || terminal) {
      void flush();
    } else if (!flushTimer && !writing) {
      flushTimer = setTimeout(() => {
        void flush();
      }, BATCH_DELAY_MS);
    }
  }
  function start(source?: RunStartedEvent) {
    if (started) return;
    emit({
      ...source,
      type: EventType.RUN_STARTED,
      threadId,
      runId,
      input: {
        ...(source?.input ?? input),
        threadId,
        runId,
        messages: request.persistedInputMessages ?? input.messages,
      },
    });
  }
  let poll: ReturnType<typeof setTimeout> | undefined;
  let pollDelay = STOP_POLL_MS;
  async function watch() {
    try {
      if (done || failure || terminal) return;
      await lease.renewIfDue();
      if (done || failure || terminal) return;
      const requested = await client.stop(runId, false, controller.signal);
      pollDelay = STOP_POLL_MS;
      if (requested) {
        stopped = true;
        cancelAgent();
      }
    } catch (error) {
      if (!done && !terminal && Date.now() >= lease.expiresAt) fail(error);
      pollDelay = Math.min(4_000, pollDelay * 2);
    } finally {
      if (!done && !stopped && !terminal && !failure)
        poll = setTimeout(() => {
          void watch();
        }, pollDelay);
    }
  }
  poll = setTimeout(() => {
    void watch();
  }, STOP_POLL_MS);
  try {
    agent.threadId = request.backendThreadId ?? threadId;
    await Promise.race([
      agent.runAgent(input, {
        onEvent: ({ event }) => {
          if (done || stopped || failure) return;
          if (event.type === EventType.RUN_STARTED) {
            start(event as RunStartedEvent);
            return;
          }
          start();
          emit(event);
        },
      }),
      interrupted,
    ]);
  } catch (error) {
    if (!stopped && !failure) {
      start();
      emit({
        type: EventType.RUN_ERROR,
        message: error instanceof Error ? error.message : "Agent failed",
      } as BaseEvent);
    }
  } finally {
    done = true;
    controller.abort();
    clearTimeout(poll);
    start();
    for (const e of finalizer.finalize({
      stopRequested: stopped,
      protocolVersion: input.protocolVersion,
    }))
      emit(e);
    await writing;
    if (!failure && queue.length) await flush();
    clearTimeout(flushTimer);
  }
  if (failure) throw failure;
}

/** Admit exactly one execution and return a durable stream reference as soon as the model starts. */
export async function startHttpThreadRun(
  runtime: CopilotIntelligenceRuntimeLike,
  agent: AbstractAgent,
  agentId: string,
  thread: ThreadSummary,
  userId: string,
  input: RunAgentInput,
): Promise<Response> {
  const client = new HttpThreadClient(
    runtime.intelligence,
    thread.id,
    userId,
    agentId,
  );
  try {
    const admission = await client.start(input.runId, input.parentRunId);
    const { run, runnerWrite, backendThreadId } = admission.data;
    if (
      run?.threadId !== thread.id ||
      run.runId !== input.runId ||
      !runnerWrite?.proof ||
      !runnerWrite.renewalSecret ||
      !Number.isFinite(Date.parse(runnerWrite.proofExpiresAt)) ||
      !Number.isFinite(Date.parse(runnerWrite.leaseExpiresAt))
    )
      throw new Error("Malformed Thread admission");
    const ack = () =>
      Response.json(
        {
          threadId: thread.id,
          runId: run.runId,
          runHistoryVersion: 1,
          transport: "http",
        },
        { headers: { "Cache-Control": "no-store" } },
      );
    if (!admission.execute) return ack();
    const lease = new RunLease(client, run.runId, runnerWrite);
    const heartbeat = setInterval(() => {
      lease.renewIfDue().catch(() => undefined);
    }, 5000);
    let prepared: Awaited<ReturnType<typeof prepareThreadInput>>;
    try {
      prepared = await prepareThreadInput(
        runtime.intelligence,
        agent,
        input,
        userId,
        thread.id,
        run.runId,
      );
    } finally {
      clearInterval(heartbeat);
    }
    if (prepared instanceof Response) {
      const eventId = randomUUID();
      await lease.use((access) =>
        client.append(
          run.runId,
          [
            {
              eventId,
              raw: {
                type: EventType.RUN_ERROR,
                threadId: thread.id,
                runId: run.runId,
                message: "Thread history unavailable for this run",
                metadata: { cpki_event_id: eventId, cpki_event_seq: 1 },
              },
            },
          ],
          access.proof,
        ),
      );
      return prepared;
    }
    await lease.renewIfDue();
    const delivery = deliverRun(client, lease, {
      agent,
      threadId: thread.id,
      backendThreadId,
      input: prepared.canonicalInput,
      persistedInputMessages: prepared.persistedInputMessages,
    });
    delivery.catch(() => logger.error("Failed to persist HTTP Thread run"));
    return ack();
  } catch (error) {
    return httpThreadError(error);
  }
}
