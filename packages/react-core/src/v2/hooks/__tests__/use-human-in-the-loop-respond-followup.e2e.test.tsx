import React from "react";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { vi } from "vitest";
import { z } from "zod";
import { useHumanInTheLoop } from "../use-human-in-the-loop";
import type { ReactHumanInTheLoop } from "../../types";
import type { HumanInTheLoopRespondOptions } from "../../types/human-in-the-loop";
import { ToolCallStatus } from "@copilotkit/core";
import { CopilotChat } from "../../components/chat/CopilotChat";
import {
  MockStepwiseAgent,
  renderWithCopilotKit,
  runFinishedEvent,
  runStartedEvent,
  toolCallChunkEvent,
  testId,
} from "../../__tests__/utils/test-helpers";

type Respond = (
  result: unknown,
  options?: HumanInTheLoopRespondOptions,
) => Promise<void>;

/**
 * Mount a HITL tool. The returned object holds the live `respond` once the
 * tool reaches Executing.
 */
function mountHitlTool(
  agent: MockStepwiseAgent,
  toolName: string,
  followUp: boolean | undefined,
): { respond?: Respond } {
  const captured: { respond?: Respond } = {};

  const HitlHost: React.FC = () => {
    const tool: ReactHumanInTheLoop<{ question: string }> = {
      name: toolName,
      description: "Respond with an optional follow-up override",
      parameters: z.object({ question: z.string() }),
      followUp,
      render: ({ status, respond }) => {
        if (status === ToolCallStatus.Executing && respond) {
          captured.respond = respond;
        }
        return <div data-testid={`${toolName}-status`}>{status}</div>;
      },
    };
    useHumanInTheLoop(tool);
    return null;
  };

  renderWithCopilotKit({
    agent,
    children: (
      <>
        <HitlHost />
        <div style={{ height: 400 }}>
          <CopilotChat welcomeScreen={false} />
        </div>
      </>
    ),
  });

  return captured;
}

/**
 * Send a user message, stream a tool call for `toolName`, finish the run, and
 * wait until the tool is Executing so `respond` is live.
 * Returns the spy on `agent.run`: each follow-up agent run adds one call.
 */
async function startHitlCall(
  agent: MockStepwiseAgent,
  toolName: string,
  captured: { respond?: Respond },
) {
  const runSpy = vi.spyOn(agent, "run");

  const input = await screen.findByRole("textbox");
  fireEvent.change(input, { target: { value: "Ask the human" } });
  fireEvent.keyDown(input, { key: "Enter", code: "Enter" });

  await waitFor(() => expect(runSpy).toHaveBeenCalledTimes(1));

  agent.emit(runStartedEvent());
  agent.emit(
    toolCallChunkEvent({
      toolCallId: testId("tc"),
      toolCallName: toolName,
      parentMessageId: testId("msg"),
      delta: JSON.stringify({ question: "Approve?" }),
    }),
  );
  agent.emit(runFinishedEvent());
  agent.complete();

  await waitFor(() => {
    expect(captured.respond).toBeDefined();
  });

  return runSpy;
}

/** Let a scheduled follow-up run start, so a missing run is detectable. */
async function flushFollowUp() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
}

function toolMessageContents(agent: MockStepwiseAgent): unknown[] {
  return agent.messages.filter((m) => m.role === "tool").map((m) => m.content);
}

describe("useHumanInTheLoop respond() follow-up override", () => {
  it("default: respond(result) without options follows the tool's followUp", async () => {
    const agent = new MockStepwiseAgent();
    const captured = mountHitlTool(agent, "defaultFollowUp", true);
    const runSpy = await startHitlCall(agent, "defaultFollowUp", captured);

    await act(async () => {
      await captured.respond!(JSON.stringify({ approved: true }));
    });

    await waitFor(() => expect(runSpy).toHaveBeenCalledTimes(2));
    expect(toolMessageContents(agent)).toContain(
      JSON.stringify({ approved: true }),
    );
  });

  it("override false: records the result and skips the follow-up run", async () => {
    const agent = new MockStepwiseAgent();
    const captured = mountHitlTool(agent, "trueToFalse", true);
    const runSpy = await startHitlCall(agent, "trueToFalse", captured);

    await act(async () => {
      await captured.respond!("recorded-only", { followUp: false });
    });

    await waitFor(() =>
      expect(toolMessageContents(agent)).toContain("recorded-only"),
    );
    await flushFollowUp();
    expect(runSpy).toHaveBeenCalledTimes(1);
  });

  it("override true: records the result and runs a follow-up even when the tool sets followUp: false", async () => {
    const agent = new MockStepwiseAgent();
    const captured = mountHitlTool(agent, "falseToTrue", false);
    const runSpy = await startHitlCall(agent, "falseToTrue", captured);

    await act(async () => {
      await captured.respond!("recorded-and-followed", { followUp: true });
    });

    await waitFor(() => expect(runSpy).toHaveBeenCalledTimes(2));
    expect(toolMessageContents(agent)).toContain("recorded-and-followed");
  });

  it("custom string: adds the string as a user message, then runs a follow-up", async () => {
    const agent = new MockStepwiseAgent();
    const captured = mountHitlTool(agent, "stringFollowUp", false);
    const runSpy = await startHitlCall(agent, "stringFollowUp", captured);

    await act(async () => {
      await captured.respond!("string-result", {
        followUp: "Now summarize the approval.",
      });
    });

    await waitFor(() => expect(runSpy).toHaveBeenCalledTimes(2));
    expect(toolMessageContents(agent)).toContain("string-result");
    expect(
      agent.messages.some(
        (m) => m.role === "user" && m.content === "Now summarize the approval.",
      ),
    ).toBe(true);
  });
});
