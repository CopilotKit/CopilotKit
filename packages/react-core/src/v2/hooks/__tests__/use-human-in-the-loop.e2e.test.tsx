import React, { useEffect, useState } from "react";
import { screen, fireEvent, waitFor, act } from "@testing-library/react";
import { z } from "zod";
import { useHumanInTheLoop } from "../use-human-in-the-loop";
import type { ReactHumanInTheLoop } from "../../types";
import { ToolCallStatus } from "@copilotkit/core";
import { useCopilotKit } from "../../context";
import { CopilotChat } from "../../components/chat/CopilotChat";
import CopilotChatToolCallsView from "../../components/chat/CopilotChatToolCallsView";
import type { AssistantMessage, Message } from "@ag-ui/core";
import {
  MockStepwiseAgent,
  MockReconnectableAgent,
  renderWithCopilotKit,
  runStartedEvent,
  runFinishedEvent,
  toolCallChunkEvent,
  textChunkEvent,
  testId,
} from "../../__tests__/utils/test-helpers";
import type { AgentSubscriber, RunAgentParameters } from "@ag-ui/client";

describe("useHumanInTheLoop E2E - HITL Tool Rendering", () => {
  describe("HITL Renderer with Status Transitions", () => {
    it("should show InProgress → Complete transitions for HITL tool", async () => {
      const agent = new MockStepwiseAgent();
      const statusHistory: ToolCallStatus[] = [];

      const HITLComponent: React.FC = () => {
        const hitlTool: ReactHumanInTheLoop<{
          action: string;
          reason: string;
        }> = {
          name: "approvalTool",
          description: "Requires human approval",
          parameters: z.object({
            action: z.string(),
            reason: z.string(),
          }),
          render: ({ status, args, result, respond, name, description }) => {
            useEffect(() => {
              if (statusHistory[statusHistory.length - 1] !== status) {
                statusHistory.push(status);
              }
            }, [status]);

            return (
              <div data-testid="hitl-tool">
                <div data-testid="hitl-name">{name}</div>
                <div data-testid="hitl-description">{description}</div>
                <div data-testid="hitl-status">{status}</div>
                <div data-testid="hitl-action">{args.action ?? ""}</div>
                <div data-testid="hitl-reason">{args.reason ?? ""}</div>
                {respond && (
                  <button
                    data-testid="hitl-approve"
                    onClick={() => respond(JSON.stringify({ approved: true }))}
                  >
                    Approve
                  </button>
                )}
                {result && <div data-testid="hitl-result">{result}</div>}
              </div>
            );
          },
        };

        useHumanInTheLoop(hitlTool);
        return null;
      };

      renderWithCopilotKit({
        agent,
        children: (
          <>
            <HITLComponent />
            <div style={{ height: 400 }}>
              <CopilotChat welcomeScreen={false} />
            </div>
          </>
        ),
      });

      const input = await screen.findByRole("textbox");
      fireEvent.change(input, { target: { value: "Request approval" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });

      await waitFor(() => {
        expect(screen.getByText("Request approval")).toBeDefined();
      });

      const messageId = testId("msg");
      const toolCallId = testId("tc");

      agent.emit(runStartedEvent());
      agent.emit(
        toolCallChunkEvent({
          toolCallId,
          toolCallName: "approvalTool",
          parentMessageId: messageId,
          delta: JSON.stringify({ action: "delete", reason: "cleanup" }),
        }),
      );

      await waitFor(() => {
        expect(screen.getByTestId("hitl-status").textContent).toBe(
          ToolCallStatus.InProgress,
        );
        expect(screen.getByTestId("hitl-action").textContent).toBe("delete");
        expect(screen.getByTestId("hitl-reason").textContent).toBe("cleanup");
      });

      agent.emit(runFinishedEvent());
      agent.complete();

      const approveButton = await screen.findByTestId("hitl-approve");
      expect(screen.getByTestId("hitl-status").textContent).toBe(
        ToolCallStatus.Executing,
      );

      fireEvent.click(approveButton);

      await waitFor(() => {
        expect(screen.getByTestId("hitl-status").textContent).toBe(
          ToolCallStatus.Complete,
        );
        expect(screen.getByTestId("hitl-result").textContent).toContain(
          "approved",
        );
        // Also wait for the useEffect to update statusHistory
        const reactMajor = parseInt(React.version.split(".")[0], 10);
        if (reactMajor >= 19) {
          // React 19 collapses effect updates enough that the exact
          // transition sequence is deterministic.
          expect(statusHistory).toEqual([
            ToolCallStatus.InProgress,
            ToolCallStatus.Executing,
            ToolCallStatus.Complete,
          ]);
        } else {
          // React 18 can emit extra effect runs and briefly transition
          // backwards (e.g. Executing → InProgress → Executing → Complete).
          // Assert the journey: start InProgress, end Complete, pass through
          // Executing, and never emit an unexpected status.
          expect(statusHistory[0]).toBe(ToolCallStatus.InProgress);
          expect(statusHistory[statusHistory.length - 1]).toBe(
            ToolCallStatus.Complete,
          );
          expect(statusHistory).toContain(ToolCallStatus.Executing);
          const allowed = new Set<ToolCallStatus>([
            ToolCallStatus.InProgress,
            ToolCallStatus.Executing,
            ToolCallStatus.Complete,
          ]);
          for (const status of statusHistory) {
            expect(allowed.has(status)).toBe(true);
          }
        }
      });
    });
  });

  describe("HITL with Interactive Respond", () => {
    it("should handle interactive respond callback during Executing state", async () => {
      const agent = new MockStepwiseAgent();
      const respondSelections: string[] = [];

      const InteractiveHITLComponent: React.FC = () => {
        const hitlTool: ReactHumanInTheLoop<{
          question: string;
          options: string[];
        }> = {
          name: "interactiveTool",
          description: "Interactive human-in-the-loop tool",
          parameters: z.object({
            question: z.string(),
            options: z.array(z.string()),
          }),
          render: ({ status, args, result, respond, name }) => (
            <div data-testid="interactive-hitl">
              <div data-testid="interactive-name">{name}</div>
              <div data-testid="interactive-status">{status}</div>
              <div data-testid="interactive-question">
                {args.question ?? ""}
              </div>
              <div data-testid="interactive-options">
                {args.options?.join(", ") ?? ""}
              </div>

              {status === ToolCallStatus.Executing && respond && (
                <div data-testid="respond-section">
                  <button
                    data-testid="respond-yes"
                    onClick={() => {
                      respondSelections.push("yes");
                      void respond(JSON.stringify({ answer: "yes" }));
                    }}
                  >
                    Respond Yes
                  </button>
                  <button
                    data-testid="respond-no"
                    onClick={() => {
                      respondSelections.push("no");
                      void respond(JSON.stringify({ answer: "no" }));
                    }}
                  >
                    Respond No
                  </button>
                </div>
              )}

              {result && <div data-testid="interactive-result">{result}</div>}
            </div>
          ),
        };

        useHumanInTheLoop(hitlTool);
        return null;
      };

      renderWithCopilotKit({
        agent,
        children: (
          <>
            <InteractiveHITLComponent />
            <div style={{ height: 400 }}>
              <CopilotChat welcomeScreen={false} />
            </div>
          </>
        ),
      });

      const input = await screen.findByRole("textbox");
      fireEvent.change(input, { target: { value: "Interactive question" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });

      await waitFor(() => {
        expect(screen.getByText("Interactive question")).toBeDefined();
      });

      const messageId = testId("msg");
      const toolCallId = testId("tc");

      agent.emit(runStartedEvent());
      agent.emit(
        toolCallChunkEvent({
          toolCallId,
          toolCallName: "interactiveTool",
          parentMessageId: messageId,
          delta: JSON.stringify({
            question: "Proceed with operation?",
            options: ["yes", "no"],
          }),
        }),
      );

      await waitFor(() => {
        expect(
          screen.getByTestId("interactive-question").textContent,
        ).toContain("Proceed with operation?");
        expect(screen.getByTestId("interactive-options").textContent).toContain(
          "yes",
        );
        expect(screen.getByTestId("interactive-options").textContent).toContain(
          "no",
        );
      });

      agent.emit(runFinishedEvent());
      agent.complete();

      await waitFor(() => {
        expect(screen.getByTestId("interactive-status").textContent).toBe(
          ToolCallStatus.Executing,
        );
        expect(screen.getByTestId("respond-section")).toBeDefined();
      });

      fireEvent.click(screen.getByTestId("respond-yes"));

      await waitFor(() => {
        expect(screen.getByTestId("interactive-status").textContent).toBe(
          ToolCallStatus.Complete,
        );
        expect(screen.getByTestId("interactive-result").textContent).toContain(
          "yes",
        );
      });

      expect(respondSelections).toEqual(["yes"]);
    });
  });

  describe("Multiple HITL Tools", () => {
    it("should handle multiple HITL tools registered simultaneously", async () => {
      const agent = new MockStepwiseAgent();

      const MultipleHITLComponent: React.FC = () => {
        const reviewTool: ReactHumanInTheLoop<{ changes: string[] }> = {
          name: "reviewTool",
          description: "Review changes",
          parameters: z.object({ changes: z.array(z.string()) }),
          render: ({ name, description, args, status }) => (
            <div data-testid="review-tool">
              {name} - {description} | Status: {status} | Changes:{" "}
              {args.changes?.length ?? 0}
            </div>
          ),
        };

        const confirmTool: ReactHumanInTheLoop<{ action: string }> = {
          name: "confirmTool",
          description: "Confirm action",
          parameters: z.object({ action: z.string() }),
          render: ({ name, description, args, status }) => (
            <div data-testid="confirm-tool">
              {name} - {description} | Status: {status} | Action:{" "}
              {args.action ?? ""}
            </div>
          ),
        };

        useHumanInTheLoop(reviewTool);
        useHumanInTheLoop(confirmTool);
        return null;
      };

      renderWithCopilotKit({
        agent,
        children: (
          <>
            <MultipleHITLComponent />
            <div style={{ height: 400 }}>
              <CopilotChat welcomeScreen={false} />
            </div>
          </>
        ),
      });

      const input = await screen.findByRole("textbox");
      fireEvent.change(input, { target: { value: "Multiple HITL" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });

      await waitFor(() => {
        expect(screen.getByText("Multiple HITL")).toBeDefined();
      });

      const messageId = testId("msg");
      const toolCallId1 = testId("tc1");
      const toolCallId2 = testId("tc2");

      agent.emit(runStartedEvent());
      agent.emit(
        toolCallChunkEvent({
          toolCallId: toolCallId1,
          toolCallName: "reviewTool",
          parentMessageId: messageId,
          delta: JSON.stringify({ changes: ["file1.ts", "file2.ts"] }),
        }),
      );
      agent.emit(
        toolCallChunkEvent({
          toolCallId: toolCallId2,
          toolCallName: "confirmTool",
          parentMessageId: messageId,
          delta: JSON.stringify({ action: "deploy" }),
        }),
      );

      await waitFor(() => {
        const reviewTool = screen.getByTestId("review-tool");
        const confirmTool = screen.getByTestId("confirm-tool");
        expect(reviewTool.textContent).toContain("Changes: 2");
        expect(confirmTool.textContent).toContain("Action: deploy");
        expect(reviewTool.textContent).toContain(ToolCallStatus.InProgress);
        expect(confirmTool.textContent).toContain(ToolCallStatus.InProgress);
      });

      agent.emit(runFinishedEvent());
      agent.complete();
    });
  });

  describe("Multiple Hook Instances", () => {
    it("should isolate state across two useHumanInTheLoop registrations", async () => {
      const agent = new MockStepwiseAgent();

      const DualHookComponent: React.FC = () => {
        const primaryTool: ReactHumanInTheLoop<{ action: string }> = {
          name: "primaryTool",
          description: "Primary approval tool",
          parameters: z.object({ action: z.string() }),
          render: ({ status, args, respond, result }) => (
            <div data-testid="primary-tool">
              <div data-testid="primary-status">{status}</div>
              <div data-testid="primary-action">{args.action ?? ""}</div>
              {respond && (
                <button
                  data-testid="primary-respond"
                  onClick={() => respond(JSON.stringify({ approved: true }))}
                >
                  Respond Primary
                </button>
              )}
              {result && <div data-testid="primary-result">{result}</div>}
            </div>
          ),
        };

        const secondaryTool: ReactHumanInTheLoop<{ detail: string }> = {
          name: "secondaryTool",
          description: "Secondary approval tool",
          parameters: z.object({ detail: z.string() }),
          render: ({ status, args, respond, result }) => (
            <div data-testid="secondary-tool">
              <div data-testid="secondary-status">{status}</div>
              <div data-testid="secondary-detail">{args.detail ?? ""}</div>
              {respond && (
                <button
                  data-testid="secondary-respond"
                  onClick={() => respond(JSON.stringify({ confirmed: true }))}
                >
                  Respond Secondary
                </button>
              )}
              {result && <div data-testid="secondary-result">{result}</div>}
            </div>
          ),
        };

        useHumanInTheLoop(primaryTool);
        useHumanInTheLoop(secondaryTool);
        return null;
      };

      renderWithCopilotKit({
        agent,
        children: (
          <>
            <DualHookComponent />
            <div style={{ height: 400 }}>
              <CopilotChat welcomeScreen={false} />
            </div>
          </>
        ),
      });

      const input = await screen.findByRole("textbox");
      fireEvent.change(input, { target: { value: "Dual hook instance" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });

      await waitFor(() => {
        expect(screen.getByText("Dual hook instance")).toBeDefined();
      });

      const messageId = testId("msg");
      const primaryToolCallId = testId("tc-primary");
      const secondaryToolCallId = testId("tc-secondary");

      agent.emit(runStartedEvent());
      agent.emit(
        toolCallChunkEvent({
          toolCallId: primaryToolCallId,
          toolCallName: "primaryTool",
          parentMessageId: messageId,
          delta: JSON.stringify({ action: "archive" }),
        }),
      );
      agent.emit(
        toolCallChunkEvent({
          toolCallId: secondaryToolCallId,
          toolCallName: "secondaryTool",
          parentMessageId: messageId,
          delta: JSON.stringify({ detail: "requires confirmation" }),
        }),
      );

      await waitFor(() => {
        expect(screen.getByTestId("primary-status").textContent).toBe(
          ToolCallStatus.InProgress,
        );
        expect(screen.getByTestId("primary-action").textContent).toBe(
          "archive",
        );
        expect(screen.getByTestId("secondary-status").textContent).toBe(
          ToolCallStatus.InProgress,
        );
        expect(screen.getByTestId("secondary-detail").textContent).toBe(
          "requires confirmation",
        );
      });

      agent.emit(runFinishedEvent());
      agent.complete();

      const primaryRespondButton = await screen.findByTestId("primary-respond");

      expect(screen.getByTestId("primary-status").textContent).toBe(
        ToolCallStatus.Executing,
      );
      expect(screen.getByTestId("secondary-status").textContent).toBe(
        ToolCallStatus.InProgress,
      );
      expect(screen.queryByTestId("secondary-respond")).toBeNull();

      fireEvent.click(primaryRespondButton);

      await waitFor(() => {
        expect(screen.getByTestId("primary-status").textContent).toBe(
          ToolCallStatus.Complete,
        );
        expect(screen.getByTestId("primary-result").textContent).toContain(
          "approved",
        );
        expect(screen.getByTestId("secondary-status").textContent).toBe(
          ToolCallStatus.Executing,
        );
        expect(screen.queryByTestId("secondary-result")).toBeNull();
      });

      const secondaryRespondButton =
        await screen.findByTestId("secondary-respond");

      fireEvent.click(secondaryRespondButton);

      await waitFor(() => {
        expect(screen.getByTestId("secondary-status").textContent).toBe(
          ToolCallStatus.Complete,
        );
        expect(screen.getByTestId("secondary-result").textContent).toContain(
          "confirmed",
        );
      });
    });
  });

  describe("HITL Tool with Dynamic Registration", () => {
    it("should support dynamic registration and unregistration of HITL tools", async () => {
      const agent = new MockStepwiseAgent();

      const DynamicHITLComponent: React.FC = () => {
        const dynamicHitl: ReactHumanInTheLoop<{ data: string }> = {
          name: "dynamicHitl",
          description: "Dynamically registered HITL",
          parameters: z.object({ data: z.string() }),
          render: ({ args, name, description }) => (
            <div data-testid="dynamic-hitl">
              {name}: {description} | Data: {args.data ?? ""}
            </div>
          ),
        };

        useHumanInTheLoop(dynamicHitl);
        return <div data-testid="hitl-enabled">HITL Enabled</div>;
      };

      const TestWrapper: React.FC = () => {
        const [enabled, setEnabled] = useState(false);

        return (
          <>
            <button
              data-testid="toggle-hitl"
              onClick={() => setEnabled((prev) => !prev)}
            >
              Toggle HITL
            </button>
            {enabled && <DynamicHITLComponent />}
            <div style={{ height: 400 }}>
              <CopilotChat welcomeScreen={false} />
            </div>
          </>
        );
      };

      renderWithCopilotKit({
        agent,
        children: <TestWrapper />,
      });

      expect(screen.queryByTestId("hitl-enabled")).toBeNull();

      const toggleButton = screen.getByTestId("toggle-hitl");
      fireEvent.click(toggleButton);

      await waitFor(() => {
        expect(screen.getByTestId("hitl-enabled")).toBeDefined();
      });

      const input = await screen.findByRole("textbox");
      fireEvent.change(input, { target: { value: "Test dynamic HITL" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });

      await waitFor(() => {
        expect(screen.getByText("Test dynamic HITL")).toBeDefined();
      });

      const messageId = testId("msg");
      const toolCallId = testId("tc");

      agent.emit(runStartedEvent());
      agent.emit(
        toolCallChunkEvent({
          toolCallId,
          toolCallName: "dynamicHitl",
          parentMessageId: messageId,
          delta: JSON.stringify({ data: "test data" }),
        }),
      );

      await waitFor(() => {
        const dynamicHitl = screen.getByTestId("dynamic-hitl");
        expect(dynamicHitl.textContent).toContain("dynamicHitl");
        expect(dynamicHitl.textContent).toContain("test data");
      });

      agent.emit(runFinishedEvent());

      fireEvent.click(toggleButton);

      await waitFor(() => {
        expect(screen.queryByTestId("hitl-enabled")).toBeNull();
      });

      fireEvent.change(input, { target: { value: "Test after disable" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });

      await waitFor(() => {
        expect(screen.getByText("Test after disable")).toBeDefined();
      });

      const messageId2 = testId("msg2");
      const toolCallId2 = testId("tc2");

      agent.emit(runStartedEvent());
      agent.emit(
        toolCallChunkEvent({
          toolCallId: toolCallId2,
          toolCallName: "dynamicHitl",
          parentMessageId: messageId2,
          delta: JSON.stringify({ data: "should not render" }),
        }),
      );

      // Wait and verify that dynamic HITL does not render
      await waitFor(
        () => {
          const dynamicRenders = screen.queryAllByTestId("dynamic-hitl");
          expect(dynamicRenders.length).toBe(0);
          expect(screen.queryByText(/should not render/)).toBeNull();
        },
        { timeout: 200 },
      );

      agent.emit(runFinishedEvent());
      agent.complete();
    });
  });

  describe("useHumanInTheLoop dependencies", () => {
    it("updates HITL renderer when optional deps change", async () => {
      const DependencyDrivenHITLComponent: React.FC = () => {
        const [version, setVersion] = useState(0);

        const hitlTool: ReactHumanInTheLoop<{ message: string }> = {
          name: "dependencyHitlTool",
          description: "Dependency-driven HITL tool",
          parameters: z.object({ message: z.string() }),
          render: ({ args }) => (
            <div data-testid="dependency-hitl-render">
              {args.message} (v{version})
            </div>
          ),
        };

        useHumanInTheLoop(hitlTool, [version]);

        const toolCallId = testId("hitl_dep_tc");
        const assistantMessage: AssistantMessage = {
          id: testId("hitl_dep_a"),
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: toolCallId,
              type: "function",
              function: {
                name: "dependencyHitlTool",
                arguments: JSON.stringify({ message: "hello" }),
              },
            } as any,
          ],
        } as any;
        const messages: Message[] = [];

        return (
          <>
            <button
              data-testid="hitl-bump-version"
              type="button"
              onClick={() => setVersion((v) => v + 1)}
            >
              Bump
            </button>
            <CopilotChatToolCallsView
              message={assistantMessage}
              messages={messages}
            />
          </>
        );
      };

      renderWithCopilotKit({
        children: <DependencyDrivenHITLComponent />,
      });

      await waitFor(() => {
        const el = screen.getByTestId("dependency-hitl-render");
        expect(el).toBeDefined();
        expect(el.textContent).toContain("hello");
        expect(el.textContent).toContain("(v0)");
      });

      fireEvent.click(screen.getByTestId("hitl-bump-version"));

      await waitFor(() => {
        const el = screen.getByTestId("dependency-hitl-render");
        expect(el.textContent).toContain("(v1)");
      });
    });
  });

  describe("HITL attribution (toolCallId + agentId)", () => {
    it("exposes toolCallId and the registered agentId to the render props", async () => {
      const agent = new MockStepwiseAgent();
      let renderedToolCallId: string | undefined;
      let renderedAgentId: string | undefined;

      const AttributionHITLComponent: React.FC = () => {
        const hitlTool: ReactHumanInTheLoop<{ action: string }> = {
          name: "scopedApprovalTool",
          description: "Scoped approval",
          agentId: "research-agent",
          parameters: z.object({ action: z.string() }),
          render: ({ toolCallId, agentId, status, args }) => {
            renderedToolCallId = toolCallId;
            renderedAgentId = agentId;
            return (
              <div data-testid="attr-hitl">
                <div data-testid="attr-tool-call-id">{toolCallId}</div>
                <div data-testid="attr-agent-id">{agentId ?? "none"}</div>
                <div data-testid="attr-status">{status}</div>
                <div data-testid="attr-action">{args.action ?? ""}</div>
              </div>
            );
          },
        };

        useHumanInTheLoop(hitlTool);
        return null;
      };

      renderWithCopilotKit({
        agent,
        children: (
          <>
            <AttributionHITLComponent />
            <div style={{ height: 400 }}>
              <CopilotChat welcomeScreen={false} />
            </div>
          </>
        ),
      });

      const input = await screen.findByRole("textbox");
      fireEvent.change(input, { target: { value: "Need approval" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });

      await waitFor(() => {
        expect(screen.getByText("Need approval")).toBeDefined();
      });

      const messageId = testId("msg");
      const toolCallId = testId("tc");

      agent.emit(runStartedEvent());
      agent.emit(
        toolCallChunkEvent({
          toolCallId,
          toolCallName: "scopedApprovalTool",
          parentMessageId: messageId,
          delta: JSON.stringify({ action: "delete" }),
        }),
      );

      await waitFor(() => {
        expect(screen.getByTestId("attr-tool-call-id").textContent).toBe(
          toolCallId,
        );
        expect(screen.getByTestId("attr-agent-id").textContent).toBe(
          "research-agent",
        );
      });

      // The same attribution must reach the render callback directly so apps
      // can correlate/resume the interrupt against the right (sub)agent.
      expect(renderedToolCallId).toBe(toolCallId);
      expect(renderedAgentId).toBe("research-agent");

      agent.emit(runFinishedEvent());
      agent.complete();
    });

    it("leaves agentId undefined for an unscoped HITL tool", async () => {
      const agent = new MockStepwiseAgent();

      const UnscopedHITLComponent: React.FC = () => {
        const hitlTool: ReactHumanInTheLoop<{ action: string }> = {
          name: "unscopedApprovalTool",
          description: "Unscoped approval",
          parameters: z.object({ action: z.string() }),
          render: ({ toolCallId, agentId, status, args }) => (
            <div data-testid="unscoped-hitl">
              <div data-testid="unscoped-tool-call-id">{toolCallId}</div>
              <div data-testid="unscoped-agent-id">{agentId ?? "none"}</div>
              <div data-testid="unscoped-status">{status}</div>
              <div data-testid="unscoped-action">{args.action ?? ""}</div>
            </div>
          ),
        };

        useHumanInTheLoop(hitlTool);
        return null;
      };

      renderWithCopilotKit({
        agent,
        children: (
          <>
            <UnscopedHITLComponent />
            <div style={{ height: 400 }}>
              <CopilotChat welcomeScreen={false} />
            </div>
          </>
        ),
      });

      const input = await screen.findByRole("textbox");
      fireEvent.change(input, { target: { value: "Need approval" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });

      await waitFor(() => {
        expect(screen.getByText("Need approval")).toBeDefined();
      });

      const messageId = testId("msg");
      const toolCallId = testId("tc");

      agent.emit(runStartedEvent());
      agent.emit(
        toolCallChunkEvent({
          toolCallId,
          toolCallName: "unscopedApprovalTool",
          parentMessageId: messageId,
          delta: JSON.stringify({ action: "archive" }),
        }),
      );

      await waitFor(() => {
        expect(screen.getByTestId("unscoped-status").textContent).toBe(
          ToolCallStatus.InProgress,
        );
        expect(screen.getByTestId("unscoped-tool-call-id").textContent).toBe(
          toolCallId,
        );
        expect(screen.getByTestId("unscoped-agent-id").textContent).toBe(
          "none",
        );
      });

      agent.emit(runFinishedEvent());
      agent.complete();

      // Attribution must survive the status transition: toolCallId stays the
      // same and agentId stays undefined once the tool reaches Executing.
      await waitFor(() => {
        expect(screen.getByTestId("unscoped-status").textContent).toBe(
          ToolCallStatus.Executing,
        );
        expect(screen.getByTestId("unscoped-tool-call-id").textContent).toBe(
          toolCallId,
        );
        expect(screen.getByTestId("unscoped-agent-id").textContent).toBe(
          "none",
        );
      });
    });
  });
});

describe("HITL Thread Reconnection Bug", () => {
  it("should show executing status when reconnecting to thread with pending HITL", async () => {
    // This test verifies that HITL tool calls work correctly when reconnecting
    // to a thread with pending (unanswered) tool calls.
    //
    // The key challenge is timing: when events are replayed asynchronously via connect(),
    // the onToolExecutionStart event may fire before the tool rendering component mounts.
    // The fix ensures executingToolCallIds is tracked at the CopilotKitProvider level,
    // so the executing state is captured early and available when components mount.

    const agent = new MockReconnectableAgent();

    const HITLComponent: React.FC = () => {
      const hitlTool: ReactHumanInTheLoop<{ action: string }> = {
        name: "approvalTool",
        description: "Requires human approval",
        parameters: z.object({ action: z.string() }),
        render: ({ status, args, respond }) => {
          return (
            <div data-testid="hitl-tool">
              <div data-testid="hitl-status">{status}</div>
              <div data-testid="hitl-action">{args.action ?? "no-action"}</div>
              {respond && (
                <button
                  data-testid="hitl-respond"
                  onClick={() => respond("approved")}
                >
                  Respond
                </button>
              )}
            </div>
          );
        },
      };

      useHumanInTheLoop(hitlTool);
      return null;
    };

    // Phase 1: Initial render and run (user starts interaction)
    const { unmount } = renderWithCopilotKit({
      agent,
      children: (
        <>
          <HITLComponent />
          <div style={{ height: 400 }}>
            <CopilotChat welcomeScreen={false} />
          </div>
        </>
      ),
    });

    const input = await screen.findByRole("textbox");
    fireEvent.change(input, { target: { value: "Request approval" } });
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });

    await waitFor(() => {
      expect(screen.getByText("Request approval")).toBeDefined();
    });

    const messageId = testId("msg");
    const toolCallId = testId("tc");

    // Emit tool call events (HITL tool call without response)
    agent.emit(runStartedEvent());
    agent.emit(
      toolCallChunkEvent({
        toolCallId,
        toolCallName: "approvalTool",
        parentMessageId: messageId,
        delta: JSON.stringify({ action: "delete" }),
      }),
    );

    await waitFor(() => {
      expect(screen.getByTestId("hitl-status").textContent).toBe(
        ToolCallStatus.InProgress,
      );
    });

    // Complete run WITHOUT responding to HITL (simulating user refresh before clicking)
    agent.emit(runFinishedEvent());
    agent.complete();

    // Verify status is Executing (the tool handler should be running waiting for response)
    await waitFor(() => {
      expect(screen.getByTestId("hitl-status").textContent).toBe(
        ToolCallStatus.Executing,
      );
    });

    // Phase 2: Unmount and remount (simulating page reload + reconnect)
    unmount();
    agent.reset();

    // Re-render with same thread (simulates reconnection)
    renderWithCopilotKit({
      agent,
      children: (
        <>
          <HITLComponent />
          <div style={{ height: 400 }}>
            <CopilotChat welcomeScreen={false} />
          </div>
        </>
      ),
    });

    // Wait for the HITL tool to render from replayed events
    await waitFor(() => {
      expect(screen.getByTestId("hitl-tool")).toBeDefined();
    });

    // Verify tool call args are correctly replayed from connect() events
    await waitFor(() => {
      expect(screen.getByTestId("hitl-action").textContent).toBe("delete");
    });

    // Restoring a pending HITL must recreate the response handler, not just its UI.
    await waitFor(() => {
      expect(screen.getByTestId("hitl-status").textContent).toBe(
        ToolCallStatus.Executing,
      );
    });
    fireEvent.click(screen.getByTestId("hitl-respond"));
    await waitFor(() => {
      expect(agent.messages).toContainEqual(
        expect.objectContaining({
          role: "tool",
          toolCallId,
          content: "approved",
        }),
      );
    });
  });

  it("should handle tool call after connect (fresh run)", async () => {
    // Tests that normal tool calls work correctly after connecting to a thread.
    // This ensures the fix for reconnection doesn't break the normal flow.

    const agent = new MockReconnectableAgent();

    const HITLComponent: React.FC = () => {
      const hitlTool: ReactHumanInTheLoop<{ task: string }> = {
        name: "taskTool",
        description: "Task approval",
        parameters: z.object({ task: z.string() }),
        render: ({ status, args, respond }) => (
          <div data-testid="task-tool">
            <div data-testid="task-status">{status}</div>
            <div data-testid="task-name">{args.task ?? "no-task"}</div>
            {respond && (
              <button
                data-testid="task-respond"
                onClick={() => respond("done")}
              >
                Done
              </button>
            )}
          </div>
        ),
      };
      useHumanInTheLoop(hitlTool);
      return null;
    };

    renderWithCopilotKit({
      agent,
      children: (
        <>
          <HITLComponent />
          <div style={{ height: 400 }}>
            <CopilotChat welcomeScreen={false} />
          </div>
        </>
      ),
    });

    // Send a message to trigger a run
    const input = await screen.findByRole("textbox");
    fireEvent.change(input, { target: { value: "Start task" } });
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });

    await waitFor(() => {
      expect(screen.getByText("Start task")).toBeDefined();
    });

    const messageId = testId("msg");
    const toolCallId = testId("tc");

    // Emit tool call
    agent.emit(runStartedEvent());
    agent.emit(
      toolCallChunkEvent({
        toolCallId,
        toolCallName: "taskTool",
        parentMessageId: messageId,
        delta: JSON.stringify({ task: "review PR" }),
      }),
    );

    // Should show inProgress while streaming
    await waitFor(() => {
      expect(screen.getByTestId("task-status").textContent).toBe(
        ToolCallStatus.InProgress,
      );
      expect(screen.getByTestId("task-name").textContent).toBe("review PR");
    });

    // Complete run - should transition to executing
    agent.emit(runFinishedEvent());
    agent.complete();

    await waitFor(() => {
      expect(screen.getByTestId("task-status").textContent).toBe(
        ToolCallStatus.Executing,
      );
    });

    // Respond - should transition to complete
    const respondButton = screen.getByTestId("task-respond");
    fireEvent.click(respondButton);

    await waitFor(() => {
      expect(screen.getByTestId("task-status").textContent).toBe(
        ToolCallStatus.Complete,
      );
    });
  });

  it("should handle multiple sequential tool calls (HITL executes one at a time)", async () => {
    // Tests that multiple HITL tools execute sequentially.
    // The second tool only starts executing after the first completes.
    // This is the expected behavior for HITL tools with followUp: true (default).

    const agent = new MockStepwiseAgent();

    const MultiToolComponent: React.FC = () => {
      const tool1: ReactHumanInTheLoop<{ id: string }> = {
        name: "tool1",
        description: "First tool",
        parameters: z.object({ id: z.string() }),
        render: ({ status, args, respond }) => (
          <div data-testid="tool1">
            <div data-testid="tool1-status">{status}</div>
            <div data-testid="tool1-id">{args.id ?? ""}</div>
            {respond && (
              <button data-testid="tool1-respond" onClick={() => respond("ok")}>
                OK
              </button>
            )}
          </div>
        ),
      };

      const tool2: ReactHumanInTheLoop<{ id: string }> = {
        name: "tool2",
        description: "Second tool",
        parameters: z.object({ id: z.string() }),
        render: ({ status, args, respond }) => (
          <div data-testid="tool2">
            <div data-testid="tool2-status">{status}</div>
            <div data-testid="tool2-id">{args.id ?? ""}</div>
            {respond && (
              <button data-testid="tool2-respond" onClick={() => respond("ok")}>
                OK
              </button>
            )}
          </div>
        ),
      };

      useHumanInTheLoop(tool1);
      useHumanInTheLoop(tool2);
      return null;
    };

    renderWithCopilotKit({
      agent,
      children: (
        <>
          <MultiToolComponent />
          <div style={{ height: 400 }}>
            <CopilotChat welcomeScreen={false} />
          </div>
        </>
      ),
    });

    const input = await screen.findByRole("textbox");
    fireEvent.change(input, { target: { value: "Multiple tools" } });
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });

    await waitFor(() => {
      expect(screen.getByText("Multiple tools")).toBeDefined();
    });

    const messageId = testId("msg");
    const tc1 = testId("tc1");
    const tc2 = testId("tc2");

    // Emit both tool calls
    agent.emit(runStartedEvent());
    agent.emit(
      toolCallChunkEvent({
        toolCallId: tc1,
        toolCallName: "tool1",
        parentMessageId: messageId,
        delta: JSON.stringify({ id: "first" }),
      }),
    );
    agent.emit(
      toolCallChunkEvent({
        toolCallId: tc2,
        toolCallName: "tool2",
        parentMessageId: messageId,
        delta: JSON.stringify({ id: "second" }),
      }),
    );

    // Both should be inProgress (tool calls received but not yet executed)
    await waitFor(() => {
      expect(screen.getByTestId("tool1-status").textContent).toBe(
        ToolCallStatus.InProgress,
      );
      expect(screen.getByTestId("tool2-status").textContent).toBe(
        ToolCallStatus.InProgress,
      );
    });

    // Complete run - FIRST tool starts executing, second remains inProgress
    // (HITL tools execute sequentially via processAgentResult)
    agent.emit(runFinishedEvent());
    agent.complete();

    await waitFor(() => {
      expect(screen.getByTestId("tool1-status").textContent).toBe(
        ToolCallStatus.Executing,
      );
      // Tool2 is still inProgress because tool1 hasn't completed yet
      expect(screen.getByTestId("tool2-status").textContent).toBe(
        ToolCallStatus.InProgress,
      );
    });

    // Respond to first tool
    fireEvent.click(screen.getByTestId("tool1-respond"));

    // After first tool completes, second tool starts executing
    await waitFor(() => {
      expect(screen.getByTestId("tool1-status").textContent).toBe(
        ToolCallStatus.Complete,
      );
      expect(screen.getByTestId("tool2-status").textContent).toBe(
        ToolCallStatus.Executing,
      );
    });

    // Respond to second tool
    fireEvent.click(screen.getByTestId("tool2-respond"));

    await waitFor(() => {
      expect(screen.getByTestId("tool2-status").textContent).toBe(
        ToolCallStatus.Complete,
      );
    });
  });

  it("should handle late-mounting component that renders executing tool", async () => {
    // Tests that a component which mounts AFTER a tool starts executing
    // still sees the correct 'executing' status.
    // This is similar to the reconnection bug but without actual reconnection.

    const agent = new MockStepwiseAgent();
    let showTool = false;
    let setShowTool: (show: boolean) => void;

    const ToggleableHITL: React.FC = () => {
      const [show, setShow] = useState(false);
      showTool = show;
      setShowTool = setShow;

      const hitlTool: ReactHumanInTheLoop<{ data: string }> = {
        name: "lateTool",
        description: "Late mounting tool",
        parameters: z.object({ data: z.string() }),
        render: ({ status, args }) => (
          <div data-testid="late-tool">
            <div data-testid="late-status">{status}</div>
            <div data-testid="late-data">{args.data ?? ""}</div>
          </div>
        ),
      };

      useHumanInTheLoop(hitlTool);

      // Only render the tool view if show is true
      // The tool is registered regardless, but rendering is conditional
      return show ? (
        <div data-testid="late-tool-container">Tool is visible</div>
      ) : null;
    };

    renderWithCopilotKit({
      agent,
      children: (
        <>
          <ToggleableHITL />
          <div style={{ height: 400 }}>
            <CopilotChat welcomeScreen={false} />
          </div>
        </>
      ),
    });

    const input = await screen.findByRole("textbox");
    fireEvent.change(input, { target: { value: "Test late mount" } });
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });

    await waitFor(() => {
      expect(screen.getByText("Test late mount")).toBeDefined();
    });

    const messageId = testId("msg");
    const toolCallId = testId("tc");

    // Emit tool call and complete run BEFORE showing the component
    agent.emit(runStartedEvent());
    agent.emit(
      toolCallChunkEvent({
        toolCallId,
        toolCallName: "lateTool",
        parentMessageId: messageId,
        delta: JSON.stringify({ data: "late-data" }),
      }),
    );
    agent.emit(runFinishedEvent());
    agent.complete();

    // Wait for tool execution to start
    await waitFor(() => {
      // The tool should be rendered by CopilotChat even if our custom component isn't shown
      expect(screen.getByTestId("late-status").textContent).toBe(
        ToolCallStatus.Executing,
      );
    });

    // Now show our custom component - it should also see the executing status
    // (This tests that the provider-level tracking works for late-mounting components)
    act(() => {
      setShowTool(true);
    });

    await waitFor(() => {
      expect(screen.getByTestId("late-tool-container")).toBeDefined();
    });

    // The status should still be executing (tracked at provider level)
    expect(screen.getByTestId("late-status").textContent).toBe(
      ToolCallStatus.Executing,
    );
  });

  it("should maintain executing state across component remount", async () => {
    // Tests that if a tool rendering component unmounts and remounts while
    // a tool is executing, it still sees the correct 'executing' status.
    // This verifies that executingToolCallIds is tracked at the provider level.
    //
    // Note: After remount, the HITL handler is recreated, so respond functionality
    // is tested separately. This test focuses on state visibility.

    const agent = new MockStepwiseAgent();
    let toggleRemount: () => void;

    const RemountableHITL: React.FC = () => {
      const [key, setKey] = useState(0);
      toggleRemount = () => setKey((k) => k + 1);

      return <HITLChild key={key} />;
    };

    const HITLChild: React.FC = () => {
      const hitlTool: ReactHumanInTheLoop<{ action: string }> = {
        name: "remountTool",
        description: "Remountable tool",
        parameters: z.object({ action: z.string() }),
        render: ({ status, args, respond }) => (
          <div data-testid="remount-tool">
            <div data-testid="remount-status">{status}</div>
            <div data-testid="remount-action">{args.action ?? ""}</div>
            {respond && <button data-testid="remount-respond">Done</button>}
          </div>
        ),
      };

      useHumanInTheLoop(hitlTool);
      return null;
    };

    renderWithCopilotKit({
      agent,
      children: (
        <>
          <RemountableHITL />
          <div style={{ height: 400 }}>
            <CopilotChat welcomeScreen={false} />
          </div>
        </>
      ),
    });

    const input = await screen.findByRole("textbox");
    fireEvent.change(input, { target: { value: "Test remount" } });
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });

    await waitFor(() => {
      expect(screen.getByText("Test remount")).toBeDefined();
    });

    const messageId = testId("msg");
    const toolCallId = testId("tc");

    // Emit tool call and complete run
    agent.emit(runStartedEvent());
    agent.emit(
      toolCallChunkEvent({
        toolCallId,
        toolCallName: "remountTool",
        parentMessageId: messageId,
        delta: JSON.stringify({ action: "test-action" }),
      }),
    );
    agent.emit(runFinishedEvent());
    agent.complete();

    // Verify executing status before remount
    await waitFor(() => {
      expect(screen.getByTestId("remount-status").textContent).toBe(
        ToolCallStatus.Executing,
      );
      expect(screen.getByTestId("remount-action").textContent).toBe(
        "test-action",
      );
    });

    // Remount the component by changing its key
    act(() => {
      toggleRemount();
    });

    // After remount, should STILL see executing status
    // This is the key assertion: executingToolCallIds survives component remounts
    // because it's tracked at the CopilotKitProvider level
    await waitFor(() => {
      expect(screen.getByTestId("remount-status").textContent).toBe(
        ToolCallStatus.Executing,
      );
      expect(screen.getByTestId("remount-action").textContent).toBe(
        "test-action",
      );
    });

    // The respond button should be present (status is executing)
    expect(screen.getByTestId("remount-respond")).toBeDefined();
  });
});

describe("HITL Run Abort", () => {
  it("rejects the pending HITL promise with an error tool result when the run is aborted", async () => {
    // Reproduces #5554: when a run is aborted (stopAgent/abortRun) while a HITL
    // tool is waiting on the user (Executing) and respond() was never called,
    // the handler must reject so core records an explicit error tool result —
    // not silently resolve to an empty string (silent state corruption).

    const agent = new MockStepwiseAgent();
    const toolExecutionEnds: Array<{ result: string; error?: string }> = [];

    const AbortHITLComponent: React.FC = () => {
      const { copilotkit } = useCopilotKit();

      useEffect(() => {
        const subscription = copilotkit.subscribe({
          onToolExecutionEnd: ({ result, error }) => {
            toolExecutionEnds.push({ result, error });
          },
        });
        return () => subscription.unsubscribe();
      }, [copilotkit]);

      const hitlTool: ReactHumanInTheLoop<{ action: string }> = {
        name: "abortApprovalTool",
        description: "Requires human approval",
        parameters: z.object({ action: z.string() }),
        render: ({ status, args, respond }) => (
          <div data-testid="abort-hitl">
            <div data-testid="abort-status">{status}</div>
            <div data-testid="abort-action">{args.action ?? ""}</div>
            {respond && <button data-testid="abort-respond">Respond</button>}
          </div>
        ),
      };

      useHumanInTheLoop(hitlTool);
      return null;
    };

    renderWithCopilotKit({
      agent,
      children: (
        <>
          <AbortHITLComponent />
          <div style={{ height: 400 }}>
            <CopilotChat welcomeScreen={false} />
          </div>
        </>
      ),
    });

    const input = await screen.findByRole("textbox");
    fireEvent.change(input, { target: { value: "Request approval" } });
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });

    await waitFor(() => {
      expect(screen.getByText("Request approval")).toBeDefined();
    });

    const messageId = testId("msg");
    const toolCallId = testId("tc");

    agent.emit(runStartedEvent());
    agent.emit(
      toolCallChunkEvent({
        toolCallId,
        toolCallName: "abortApprovalTool",
        parentMessageId: messageId,
        delta: JSON.stringify({ action: "delete" }),
      }),
    );

    await waitFor(() => {
      expect(screen.getByTestId("abort-status").textContent).toBe(
        ToolCallStatus.InProgress,
      );
    });

    // Finish the run so the HITL handler starts executing (Executing state).
    agent.emit(runFinishedEvent());
    agent.complete();

    await waitFor(() => {
      expect(screen.getByTestId("abort-status").textContent).toBe(
        ToolCallStatus.Executing,
      );
    });

    // Abort the run WITHOUT responding. This fires the AbortSignal that core
    // passes to the tool handler.
    act(() => {
      agent.abortRun();
    });

    // The handler must settle with an explicit error tool result.
    await waitFor(() => {
      expect(toolExecutionEnds.length).toBeGreaterThan(0);
      const last = toolExecutionEnds[toolExecutionEnds.length - 1];
      expect(last.error).toBeDefined();
      expect(last.error).not.toBe("");
    });
  });
});

describe("useHumanInTheLoop per-call followUp (#3206)", () => {
  /** Counts runAgent invocations; the counter is shared with the per-thread clone. */
  class CountingMockAgent extends MockStepwiseAgent {
    private _counter = { runs: 0 };

    get runCount(): number {
      return this._counter.runs;
    }

    clone(): this {
      const cloned = super.clone();
      (cloned as unknown as CountingMockAgent)._counter = this._counter;
      return cloned;
    }

    async runAgent(
      parameters?: RunAgentParameters,
      subscriber?: AgentSubscriber,
    ) {
      this._counter.runs++;
      return super.runAgent(parameters, subscriber);
    }
  }

  /** Submit a message and drive one tool call to the Executing state. */
  async function driveToExecuting(
    agent: MockStepwiseAgent,
    toolCallName: string,
    args: Record<string, unknown>,
  ) {
    const input = await screen.findByRole("textbox");
    fireEvent.change(input, { target: { value: "Request approval" } });
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });

    await waitFor(() => {
      expect(screen.getByText("Request approval")).toBeDefined();
    });

    agent.emit(runStartedEvent());
    agent.emit(
      toolCallChunkEvent({
        toolCallId: testId("tc"),
        toolCallName,
        parentMessageId: testId("msg"),
        delta: JSON.stringify(args),
      }),
    );

    await waitFor(() => {
      expect(screen.getByTestId("hitl-status").textContent).toBe(
        ToolCallStatus.InProgress,
      );
    });

    agent.emit(runFinishedEvent());

    await waitFor(() => {
      expect(screen.getByTestId("hitl-status").textContent).toBe(
        ToolCallStatus.Executing,
      );
    });
  }

  function PerCallFollowUpHITL({
    toolName,
    followUp,
    respondArgs,
  }: {
    toolName: string;
    followUp?: boolean | string;
    respondArgs: {
      result: unknown;
      followUp?: boolean | string;
    };
  }) {
    const hitlTool: ReactHumanInTheLoop<{ action: string }> = {
      name: toolName,
      description: "Requires human approval",
      parameters: z.object({ action: z.string() }),
      ...(followUp !== undefined ? { followUp } : {}),
      render: ({ status, args, result, respond }) => (
        <div data-testid="hitl-tool">
          <div data-testid="hitl-status">{status}</div>
          <div data-testid="hitl-action">{args.action ?? ""}</div>
          {respond && (
            <button
              data-testid="hitl-respond"
              onClick={() =>
                void respond(respondArgs.result, {
                  followUp: respondArgs.followUp,
                })
              }
            >
              Respond
            </button>
          )}
          {result && <div data-testid="hitl-result">{result}</div>}
        </div>
      ),
    };

    useHumanInTheLoop(hitlTool);
    return null;
  }

  it("respond(result, { followUp: false }) overrides a registered followUp: true", async () => {
    const agent = new CountingMockAgent();

    renderWithCopilotKit({
      agent,
      children: (
        <>
          <PerCallFollowUpHITL
            toolName="overrideFollowUpTool"
            followUp={true}
            respondArgs={{ result: "rejected", followUp: false }}
          />
          <div style={{ height: 400 }}>
            <CopilotChat welcomeScreen={false} />
          </div>
        </>
      ),
    });

    await driveToExecuting(agent, "overrideFollowUpTool", {
      action: "delete",
    });
    expect(agent.runCount).toBe(1);

    fireEvent.click(screen.getByTestId("hitl-respond"));

    // The tool result is the bare result: the wrapper never lands in the
    // transcript.
    await waitFor(() => {
      expect(screen.getByTestId("hitl-status").textContent).toBe(
        ToolCallStatus.Complete,
      );
      expect(screen.getByTestId("hitl-result").textContent).toBe("rejected");
    });

    // No follow-up run starts: give the (suppressed) follow-up time to fire.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(agent.runCount).toBe(1);

    agent.complete();
  });

  it("respond(result, { followUp: 'text' }) injects a user message and re-runs once", async () => {
    const agent = new CountingMockAgent();

    renderWithCopilotKit({
      agent,
      children: (
        <>
          <PerCallFollowUpHITL
            toolName="stringFollowUpTool"
            followUp={false}
            respondArgs={{
              result: "rejected",
              followUp: "please try a different approach",
            }}
          />
          <div style={{ height: 400 }}>
            <CopilotChat welcomeScreen={false} />
          </div>
        </>
      ),
    });

    await driveToExecuting(agent, "stringFollowUpTool", {
      action: "delete",
    });

    fireEvent.click(screen.getByTestId("hitl-respond"));

    // The per-call string triggers exactly one follow-up run.
    await waitFor(() => {
      expect(agent.runCount).toBe(2);
    });

    // The injected user message reaches the chat, then the agent answers it.
    await waitFor(() => {
      expect(screen.getByText("please try a different approach")).toBeDefined();
    });

    agent.emit(runStartedEvent());
    agent.emit(
      textChunkEvent(testId("followup"), "Trying a different approach"),
    );

    await waitFor(() => {
      expect(screen.getByText("Trying a different approach")).toBeDefined();
      expect(screen.getByTestId("hitl-result").textContent).toBe("rejected");
    });

    agent.emit(runFinishedEvent());
    agent.complete();
  });

  it("unmounting between respond() and core's read keeps the bare result", async () => {
    const agent = new CountingMockAgent();
    const toolExecutionEnds: Array<{ result: string; error?: string }> = [];

    const Probe: React.FC = () => {
      const { copilotkit } = useCopilotKit();
      useEffect(() => {
        const subscription = copilotkit.subscribe({
          onToolExecutionEnd: ({ result, error }) => {
            toolExecutionEnds.push({ result, error });
          },
        });
        return () => subscription.unsubscribe();
      }, [copilotkit]);
      return null;
    };

    // The HITL registration can be hidden without touching the provider, so
    // unmounting it mid-flight exercises the hook teardown specifically.
    const ToggleableHITL: React.FC = () => {
      const [show, setShow] = useState(true);
      return (
        <>
          {show && (
            <PerCallFollowUpHITL
              toolName="unmountFollowUpTool"
              followUp={true}
              respondArgs={{ result: "rejected", followUp: false }}
            />
          )}
          <button data-testid="hide-hitl" onClick={() => setShow(false)}>
            Hide
          </button>
        </>
      );
    };

    renderWithCopilotKit({
      agent,
      children: (
        <>
          <Probe />
          <ToggleableHITL />
          <div style={{ height: 400 }}>
            <CopilotChat welcomeScreen={false} />
          </div>
        </>
      ),
    });

    await driveToExecuting(agent, "unmountFollowUpTool", {
      action: "delete",
    });

    fireEvent.click(screen.getByTestId("hitl-respond"));

    // Unmount the hook immediately: the per-call value already travels with
    // the resolved promise, so core must not need the registration any more.
    fireEvent.click(screen.getByTestId("hide-hitl"));

    await waitFor(() => {
      expect(toolExecutionEnds.length).toBeGreaterThan(0);
      const last = toolExecutionEnds[toolExecutionEnds.length - 1];
      expect(last.error).toBeUndefined();
      expect(last.result).toBe("rejected");
    });

    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(agent.runCount).toBe(1);

    agent.complete();
  });
});
