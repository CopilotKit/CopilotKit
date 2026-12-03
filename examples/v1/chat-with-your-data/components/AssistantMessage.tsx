import { CopilotChatAssistantMessage } from "@copilotkit/react-core/v2";
import type { CopilotChatAssistantMessageProps } from "@copilotkit/react-core/v2";

function CustomAssistantMessageComponent(
  props: CopilotChatAssistantMessageProps,
) {
  return (
    <CopilotChatAssistantMessage
      {...props}
      className="rounded-lg bg-[var(--ck-grey-100)] px-4 py-3 text-[var(--ck-text-primary)]"
      // The answer's first paragraph keeps its prose top margin, which would
      // add to the bubble's padding: the markdown renderer wraps its output,
      // so prose's own first-child reset doesn't reach it.
      markdownRenderer="[&>:first-child]:mt-0"
    />
  );
}

export const CustomAssistantMessage =
  CustomAssistantMessageComponent as typeof CopilotChatAssistantMessage;
