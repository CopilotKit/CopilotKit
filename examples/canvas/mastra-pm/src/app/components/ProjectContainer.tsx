import type { AgentState } from "@/lib/state";
import { ProjectHeader } from "./ProjectHeader";
import { KanbanBoard } from "./KanbanBoard";
import { TeamSection } from "./TeamSection";

interface ProjectContainerProps {
  state: AgentState;
  /** The colour the agent set with setThemeColor, or null before it has. */
  themeColor: string | null;
}

export function ProjectContainer({ state, themeColor }: ProjectContainerProps) {
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <section className="ck-glass flex shrink-0 flex-col gap-4 p-4 xl:flex-row xl:items-center xl:justify-between">
        <ProjectHeader
          name={state?.projectName}
          description={state?.projectDescription}
          themeColor={themeColor}
        />
        <TeamSection state={state} />
      </section>
      <KanbanBoard state={state} themeColor={themeColor} />
    </div>
  );
}
