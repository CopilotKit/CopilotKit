"use client";

import { useRenderTool } from "@copilotkit/react-core/v2";
import {
  CircleAlert,
  CircleStop,
  FileText,
  Globe,
  Library,
  LoaderCircle,
  PenLine,
  TriangleAlert,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { z } from "zod";
import {
  toolFailureReason,
  toolOutcome,
  useAgentIsRunning,
} from "./tool-outcome";

/**
 * - "warning": the call finished but part of it failed.
 * - "stopped": the person stopped the run; neutral, not an error.
 */
type RowState = "running" | "done" | "warning" | "stopped" | "failed";

const BADGE: Record<RowState, string> = {
  running: "bg-white text-[var(--ck-text-secondary)]",
  done: "bg-white text-[var(--ck-text-secondary)]",
  stopped: "bg-white text-[var(--ck-text-secondary)]",
  warning: "bg-[#fef0c7] text-[#93370d]",
  failed: "bg-[#fdecec] text-[#b42318]",
};

const LABEL: Record<RowState, string> = {
  running: "text-[var(--ck-text-primary)]",
  done: "text-[var(--ck-text-primary)]",
  stopped: "text-[var(--ck-text-primary)]",
  warning: "text-[#93370d]",
  failed: "text-[#b42318]",
};

/** One compact transcript line for a tool call: icon, label, the argument that matters. */
function ToolRow({
  icon: Icon,
  label,
  detail,
  joiner = " · ",
  state,
  wrap = false,
}: {
  icon: LucideIcon;
  label: string;
  detail?: string;
  /** Text between the label and the detail. */
  joiner?: string;
  state: RowState;
  /** Let the detail wrap (for an error message a person needs to read in full). */
  wrap?: boolean;
}) {
  const StateIcon =
    state === "running"
      ? LoaderCircle
      : state === "failed"
        ? CircleAlert
        : state === "warning"
          ? TriangleAlert
          : state === "stopped"
            ? CircleStop
            : Icon;
  return (
    <div
      role={state === "failed" ? "alert" : undefined}
      className="my-1.5 flex min-w-0 items-start gap-2 text-sm leading-6"
    >
      <span
        aria-hidden="true"
        className={`flex size-6 shrink-0 items-center justify-center rounded-[var(--ck-radius-item)] ${BADGE[state]}`}
      >
        <StateIcon
          className={`size-3.5 ${state === "running" ? "animate-spin" : ""}`}
        />
      </span>
      <span
        className={`min-w-0 ${wrap ? "" : "truncate"} text-[var(--ck-text-secondary)]`}
        title={detail}
      >
        <span className={`font-medium ${LABEL[state]}`}>{label}</span>
        {detail ? (
          <span>
            {joiner}
            {detail}
          </span>
        ) : null}
      </span>
    </div>
  );
}

/*
 * The agents write these sentences into the Search tool result: search_node in
 * agents/python/src/lib/search.py and in agents/typescript/src/search.ts. Change
 * all three together; the agents' tests hold copies of these patterns.
 */
/** Every query failed: "Search failed: <reasons>. Do not retry ...". */
const SEARCH_FAILED = /^Search failed: ([\s\S]*?)\.(?: Do not retry|$)/;
/** Some queries failed: '... Some searches failed: "<query>" (<reason>); ...' */
const SOME_SEARCHES_FAILED = /\. Some searches failed: ([\s\S]+?)\.?$/;
/** The search found nothing worth keeping. */
const NO_RESOURCES = "Added the following resources: []";

function SearchRow({
  agentId,
  queries,
  status,
  result,
}: {
  agentId: string;
  queries: string[];
  status: string;
  result?: string;
}) {
  const running = useAgentIsRunning(agentId);
  const query = queries.filter(Boolean).join(", ");

  if (status !== "complete") {
    return running ? (
      <ToolRow
        icon={Globe}
        state="running"
        label={query ? "Searching the web for" : "Searching the web…"}
        joiner=" "
        detail={query ? `${query}…` : undefined}
      />
    ) : (
      <ToolRow
        icon={Globe}
        state="failed"
        label="Search did not finish"
        detail={query || undefined}
      />
    );
  }

  // The runtime closes a call left open by Stop or a dead run with a status
  // JSON result; a thrown tool returns "Error: ...".
  const outcome = toolOutcome(result);
  if (outcome === "stopped") {
    return (
      <ToolRow
        icon={Globe}
        state="stopped"
        label="Search stopped"
        detail={query || undefined}
      />
    );
  }
  if (outcome === "failed") {
    return (
      <ToolRow
        icon={Globe}
        state="failed"
        label="Search failed"
        detail={toolFailureReason(result) ?? (query || undefined)}
        wrap
      />
    );
  }

  const failure = result?.match(SEARCH_FAILED);
  if (failure) {
    return (
      <ToolRow
        icon={Globe}
        state="failed"
        label="Search failed"
        detail={failure[1]}
        wrap
      />
    );
  }
  const someFailed = result?.match(SOME_SEARCHES_FAILED)?.[1];
  if (result?.startsWith(NO_RESOURCES)) {
    return (
      <ToolRow
        icon={Globe}
        state="failed"
        label="Search found no sources"
        detail={
          someFailed
            ? `Some searches failed: ${someFailed}`
            : query || undefined
        }
        wrap={Boolean(someFailed)}
      />
    );
  }
  if (someFailed) {
    return (
      <ToolRow
        icon={Globe}
        state="warning"
        label="Some searches failed"
        detail={someFailed}
        wrap
      />
    );
  }
  return (
    <ToolRow
      icon={Globe}
      state="done"
      label="Searched the web"
      detail={query}
    />
  );
}

function SettledRow({
  agentId,
  status,
  result,
  icon,
  running,
  done,
  unfinished,
  stopped,
  failed,
  detail,
}: {
  agentId: string;
  status: string;
  result?: string;
  icon: LucideIcon;
  running: string;
  done: string;
  /** No result, and the agent is no longer running: the work never finished. */
  unfinished: string;
  stopped: string;
  failed: string;
  detail?: string;
}) {
  const agentRunning = useAgentIsRunning(agentId);

  if (status !== "complete") {
    // A call without a result is still working only while the agent runs. If
    // the run ended first (the stream broke or the run died), the work never
    // finished, so the done label would claim something that did not happen.
    return agentRunning ? (
      <ToolRow icon={icon} state="running" label={running} detail={detail} />
    ) : (
      <ToolRow icon={icon} state="failed" label={unfinished} detail={detail} />
    );
  }

  const outcome = toolOutcome(result);
  if (outcome === "stopped") {
    return (
      <ToolRow icon={icon} state="stopped" label={stopped} detail={detail} />
    );
  }
  if (outcome === "failed") {
    return (
      <ToolRow
        icon={icon}
        state="failed"
        label={failed}
        detail={toolFailureReason(result) ?? detail}
        wrap
      />
    );
  }
  return <ToolRow icon={icon} state="done" label={done} detail={detail} />;
}

function wordCount(text?: string) {
  const words = text?.trim().split(/\s+/).filter(Boolean).length ?? 0;
  return words === 0 ? undefined : `${words} words`;
}

/** Registers a one-line transcript renderer for each tool the research agent calls. */
export function useResearchToolRows(agentId: string) {
  useRenderTool(
    {
      name: "Search",
      agentId,
      parameters: z.object({ queries: z.array(z.string()) }),
      render: ({ parameters, status, result }) => (
        <SearchRow
          agentId={agentId}
          queries={parameters.queries ?? []}
          status={status}
          result={result}
        />
      ),
    },
    [agentId],
  );

  useRenderTool(
    {
      name: "ExtractResources",
      agentId,
      parameters: z.object({
        resources: z.array(
          z.object({
            url: z.string(),
            title: z.string(),
            description: z.string(),
          }),
        ),
      }),
      // The Python agent never posts a result for ExtractResources: the call
      // is not kept in the graph's messages, so the end-of-run messages
      // snapshot drops it from the transcript. It reads as unfinished only
      // when a run dies before that snapshot arrives.
      render: ({ parameters, status, result }) => {
        const count = parameters.resources?.length ?? 0;
        return (
          <SettledRow
            agentId={agentId}
            status={status}
            result={result}
            icon={Library}
            running="Picking the best sources…"
            done={count === 1 ? "Added 1 source" : `Added ${count} sources`}
            unfinished="Picking sources did not finish"
            stopped="Picking sources stopped"
            failed="Picking sources failed"
          />
        );
      },
    },
    [agentId],
  );

  useRenderTool(
    {
      name: "WriteResearchQuestion",
      agentId,
      parameters: z.object({ research_question: z.string() }),
      render: ({ parameters, status, result }) => (
        <SettledRow
          agentId={agentId}
          status={status}
          result={result}
          icon={PenLine}
          running="Writing the research question…"
          done="Set the research question"
          unfinished="The research question did not finish"
          stopped="Research question stopped"
          failed="Could not set the research question"
          detail={parameters.research_question || undefined}
        />
      ),
    },
    [agentId],
  );

  useRenderTool(
    {
      name: "WriteReport",
      agentId,
      parameters: z.object({ report: z.string() }),
      render: ({ parameters, status, result }) => (
        <SettledRow
          agentId={agentId}
          status={status}
          result={result}
          icon={FileText}
          running="Writing the report…"
          done="Wrote the report"
          unfinished="The report did not finish"
          stopped="Report stopped"
          failed="Could not write the report"
          detail={wordCount(parameters.report)}
        />
      ),
    },
    [agentId],
  );
}
