"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useAgent, useHumanInTheLoop } from "@copilotkit/react-core/v2";
import { EditResourceDialog } from "./EditResourceDialog";
import { AddResourceDialog } from "./AddResourceDialog";
import { Resources } from "./Resources";
import type { AgentState, Resource } from "@/lib/types";
import { useModelSelectorContext } from "@/lib/model-selector-provider";
import { z } from "zod";

/** Tailwind's lg breakpoint, where the canvas gets a screen-height panel of its own. */
const WIDE = "(min-width: 64rem)";

/**
 * Below lg the page scrolls as a whole, so the draft grows to fit its text
 * rather than scrolling inside a fixed box. From lg up the canvas panel scrolls
 * and the draft keeps the height its flex layout gives it.
 */
function useDraftHeight(text: string) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const [wide, setWide] = useState(true);

  useEffect(() => {
    const query = window.matchMedia(WIDE);
    const update = () => setWide(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);

  useLayoutEffect(() => {
    const draft = ref.current;
    if (!draft) return;
    draft.style.height = "";
    if (wide) return;
    // scrollHeight covers the text and padding; add the borders.
    const borders = draft.offsetHeight - draft.clientHeight;
    draft.style.height = `${draft.scrollHeight + borders}px`;
  }, [text, wide]);

  return ref;
}

export function ResearchCanvas() {
  const { model, agent } = useModelSelectorContext();

  const { agent: researchAgent, isReady } = useAgent({ agentId: agent });
  const state: AgentState = {
    model,
    research_question: "",
    resources: [],
    report: "",
    logs: [],
    ...(researchAgent.state as Partial<AgentState> | undefined),
  };
  const setState = (nextState: AgentState) => {
    if (!isReady) {
      return;
    }

    researchAgent.setState(nextState);
  };
  const resources: Resource[] = state.resources || [];
  const draftRef = useDraftHeight(state.report || "");

  useHumanInTheLoop(
    {
      agentId: agent,
      name: "DeleteResources",
      description:
        "Prompt the user for resource delete confirmation, and then perform resource deletion",
      parameters: z.object({
        urls: z.array(z.string()),
      }),
      render: ({ args, status, respond }) => {
        if (status === "complete") {
          return (
            <div
              role="status"
              className="my-1.5 text-sm text-[var(--ck-text-secondary)]"
            >
              Response recorded.
            </div>
          );
        }

        return (
          <div
            data-test-id="delete-resource-generative-ui-container"
            className="my-2 space-y-3"
          >
            <div className="text-sm font-semibold text-[var(--ck-text-primary)]">
              Delete these sources?
            </div>
            <Resources
              resources={resources.filter((resource) =>
                (args.urls || []).includes(resource.url),
              )}
              customWidth={220}
            />
            {status === "executing" && (
              <div className="flex justify-start gap-2">
                <button
                  type="button"
                  onClick={() => void respond?.("NO")}
                  className="h-8 rounded-[var(--ck-radius-card)] border border-[var(--ck-border-container)] bg-transparent px-3 text-sm font-medium text-[var(--ck-text-primary)] transition-colors hover:bg-[var(--ck-grey-200)]"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  data-test-id="button-delete"
                  onClick={() => void respond?.("YES")}
                  className="h-8 rounded-[var(--ck-radius-card)] bg-[var(--ck-text-primary)] px-3 text-sm font-medium text-white transition-colors hover:bg-[#2a2d31]"
                >
                  Delete
                </button>
              </div>
            )}
          </div>
        );
      },
    },
    [agent, resources],
  );

  const setResources = (nextResources: Resource[]) => {
    setState({ ...state, resources: nextResources });
  };

  // const [resources, setResources] = useState<Resource[]>(dummyResources);
  const [newResource, setNewResource] = useState<Resource>({
    url: "",
    title: "",
    description: "",
  });
  const [isAddResourceOpen, setIsAddResourceOpen] = useState(false);

  const addResource = () => {
    if (newResource.url) {
      setResources([...resources, { ...newResource }]);
      setNewResource({ url: "", title: "", description: "" });
      setIsAddResourceOpen(false);
    }
  };

  const removeResource = (url: string) => {
    setResources(
      resources.filter((resource: Resource) => resource.url !== url),
    );
  };

  const [editResource, setEditResource] = useState<Resource | null>(null);
  const [originalUrl, setOriginalUrl] = useState<string | null>(null);
  const [isEditResourceOpen, setIsEditResourceOpen] = useState(false);

  const handleCardClick = (resource: Resource) => {
    setEditResource({ ...resource }); // Ensure a new object is created
    setOriginalUrl(resource.url); // Store the original URL
    setIsEditResourceOpen(true);
  };

  const updateResource = () => {
    if (editResource && originalUrl) {
      setResources(
        resources.map((resource) =>
          resource.url === originalUrl ? { ...editResource } : resource,
        ),
      );
      setEditResource(null);
      setOriginalUrl(null);
      setIsEditResourceOpen(false);
    }
  };

  return (
    <div className="w-full p-4 lg:h-full lg:overflow-y-auto">
      <fieldset
        disabled={!isReady}
        aria-busy={!isReady}
        className="flex min-h-full min-w-0 flex-col gap-6 border-0 p-0"
      >
        <section>
          <h2 className="mb-2 text-sm font-semibold text-[var(--ck-text-primary)]">
            Research Question
          </h2>
          <Input
            placeholder="What do you want to find out?"
            value={state.research_question || ""}
            onChange={(e) =>
              setState({ ...state, research_question: e.target.value })
            }
            aria-label="Research question"
            className="h-12 rounded-[var(--ck-radius-card)] border-[var(--ck-border-container)] bg-white px-4 text-base shadow-none focus-visible:ring-0 placeholder:text-[var(--ck-text-secondary)]"
          />
        </section>

        <section>
          <div className="mb-2 flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-[var(--ck-text-primary)]">
              Resources
            </h2>
            <EditResourceDialog
              isOpen={isEditResourceOpen}
              onOpenChange={setIsEditResourceOpen}
              editResource={editResource}
              setEditResource={setEditResource}
              updateResource={updateResource}
            />
            <AddResourceDialog
              isOpen={isAddResourceOpen}
              onOpenChange={setIsAddResourceOpen}
              newResource={newResource}
              setNewResource={setNewResource}
              addResource={addResource}
            />
          </div>
          {resources.length === 0 && (
            <p className="rounded-[var(--ck-radius-card)] border border-dashed border-[var(--ck-grey-600)] px-4 py-6 text-sm text-[var(--ck-text-secondary)]">
              No sources yet. Ask the assistant a question and it will collect
              them here, or add one yourself.
            </p>
          )}

          {resources.length !== 0 && (
            <Resources
              resources={resources}
              handleCardClick={isReady ? handleCardClick : undefined}
              removeResource={isReady ? removeResource : undefined}
            />
          )}
        </section>

        <section className="flex flex-1 flex-col">
          <h2 className="mb-2 text-sm font-semibold text-[var(--ck-text-primary)]">
            Research Draft
          </h2>
          <Textarea
            ref={draftRef}
            data-test-id="research-draft"
            placeholder="The draft appears here as the agent writes it. You can edit it too."
            value={state.report || ""}
            onChange={(e) => setState({ ...state, report: e.target.value })}
            rows={10}
            aria-label="Research draft"
            className="min-h-[240px] rounded-[var(--ck-radius-card)] border-[var(--ck-border-container)] bg-white px-4 py-3 text-[15px] leading-relaxed shadow-none focus-visible:ring-0 placeholder:text-[var(--ck-text-secondary)] lg:flex-1"
          />
        </section>
      </fieldset>
    </div>
  );
}
