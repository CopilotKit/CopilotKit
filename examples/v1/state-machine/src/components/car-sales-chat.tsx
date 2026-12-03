"use client";

import { cn } from "@/lib/utils/cn";
import {
  useStageBuildCar,
  useStageGetContactInfo,
  useStageGetPaymentInfo,
  useStageConfirmOrder,
  useStageSellFinancing,
  useStageGetFinancingInfo,
} from "@/lib/stages";

import { CopilotChat } from "@copilotkit/react-core/v2";
import { UserMessage, AssistantMessage } from "./chat-message";
import { messageViewWithRunError } from "./RunError";

export interface ChatProps {
  className?: string;
}

const initialMessage =
  "Hi, I'm Fio, your AI car salesman. First, let's get your contact information before we get started.";

// Fio's message bubbles, plus the failed-run notice. The notice reads the
// RunErrorProvider that AppShell puts around this chat, so the chat itself
// never touches the agent.
const SalesMessageView = messageViewWithRunError({
  userMessage: {
    children: ({ message }) => <UserMessage message={message} />,
  },
  assistantMessage: {
    children: ({
      message,
      messages,
      isRunning,
      markdownRenderer,
      toolCallsView,
    }) => (
      <AssistantMessage
        message={message}
        messages={messages}
        isRunning={isRunning}
        markdownRenderer={markdownRenderer}
        toolCallsView={toolCallsView}
      />
    ),
  },
});

export function CarSalesChat({ className }: ChatProps) {
  // Add the stages of the state machine
  useStageGetContactInfo();
  useStageBuildCar();
  useStageSellFinancing();
  useStageGetPaymentInfo();
  useStageGetFinancingInfo();
  useStageConfirmOrder();

  return (
    <div
      className={cn(
        "ck-glass ck-chat-embedded flex min-h-0 w-full flex-col overflow-hidden",
        className,
      )}
    >
      <div className="min-h-0 w-full flex-1">
        <CopilotChat
          className="h-full w-full"
          agentId="default"
          labels={{ welcomeMessageText: initialMessage }}
          messageView={SalesMessageView}
        />
      </div>
    </div>
  );
}
