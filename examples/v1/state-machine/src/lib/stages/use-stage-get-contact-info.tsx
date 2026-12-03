import { ContactInfo } from "@/components/generative-ui/contact-info";
import { useGlobalState } from "@/lib/stages";
import { handoffs } from "@/lib/stages/handoffs";
import type { ContactInfo as ContactInfoValues } from "@/lib/types";
import { useHumanInTheLoop } from "@copilotkit/react-core/v2";
import { useRef } from "react";
import { z } from "zod";

/**
  useStateGetContactInfo is a hook that will add this stage to the state machine. It is responsible for:
  - Getting the contact information of the user.
  - Storing the contact information in the global state.
  - Moving to the next stage, buildCar.
*/
export function useStageGetContactInfo() {
  const { setContactInfo, stage, setStage } = useGlobalState();
  // What each form sent, by tool call. Changing stage re-registers this tool,
  // which remounts the card, so it would otherwise come back empty.
  const submissions = useRef(new Map<string, ContactInfoValues>());

  // Render the ContactInfo component and wait for the user's response.
  useHumanInTheLoop(
    {
      name: "getContactInformation",
      description: "Get the contact information of the user",
      available: stage === "getContactInfo",
      parameters: z.object({}),
      render: ({ status, respond, toolCallId }) => {
        return (
          <ContactInfo
            status={status}
            submitted={submissions.current.get(toolCallId)}
            onSubmit={async (name, email, phone) => {
              if (!respond) return;

              // Commit the contact information to the global state.
              submissions.current.set(toolCallId, { name, email, phone });
              setContactInfo({ name, email, phone });

              // This move the state machine to the next stage, buildCar deterministically.
              setStage("buildCar");

              // Let the agent know that the user has submitted their contact information.
              await respond(handoffs.contactInfoSubmitted);
            }}
          />
        );
      },
    },
    [stage],
  );
}
