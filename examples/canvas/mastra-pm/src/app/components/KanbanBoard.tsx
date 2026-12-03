import type { AgentState } from "@/lib/state";
import { columnTint } from "@/lib/theme-color";
import { Avatar } from "./Avatar";

interface KanbanBoardProps {
  state: AgentState;
  /** The colour the agent set with setThemeColor, or null before it has. */
  themeColor: string | null;
}

const columns = [
  { status: "todo", label: "To Do", dot: "bg-[var(--ck-grey-600)]" },
  { status: "in-progress", label: "In Progress", dot: "bg-amber-500" },
  { status: "done", label: "Done", dot: "bg-emerald-600" },
] as const;

export function KanbanBoard({ state, themeColor }: KanbanBoardProps) {
  const tint = columnTint(themeColor);
  // Columns follow the board's own width, not the screen's, so they stack
  // when the docked chat leaves the board too narrow for three. Stacked, the
  // board scrolls as a whole instead of each column.
  return (
    <div className="@container md:min-h-0 md:flex-1 md:overflow-y-auto">
      <div className="grid grid-cols-1 gap-2 @min-[40rem]:h-full @min-[40rem]:grid-cols-3">
        {columns.map(({ status, label, dot }) => {
          const tasks = (state?.tasks ?? []).filter(
            (task) => task.status === status,
          );
          return (
            <section
              key={status}
              aria-label={label}
              className="ck-glass flex min-h-0 flex-col"
              style={tint}
            >
              <div className="flex items-center gap-2 px-4 pt-4 pb-3">
                <span
                  aria-hidden="true"
                  className={`size-2 shrink-0 rounded-full ${dot}`}
                />
                <h3 className="text-sm font-semibold text-[var(--ck-text-primary)]">
                  {label}
                </h3>
                <span className="ml-auto rounded-full bg-[var(--ck-white-70)] px-2 py-0.5 text-xs font-medium text-[var(--ck-text-secondary)] tabular-nums">
                  {tasks.length}
                  <span className="sr-only">
                    {tasks.length === 1 ? " task" : " tasks"}
                  </span>
                </span>
              </div>
              <ul className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-4 pb-4">
                {tasks.map((task) => (
                  <li key={task.id}>
                    <TaskCard
                      task={task}
                      assignedUser={state?.users?.find(
                        (user) => user.id === task.assignedTo,
                      )}
                    />
                  </li>
                ))}
                {tasks.length === 0 && (
                  <li className="rounded-[var(--ck-radius-card)] border border-dashed border-[var(--ck-grey-600)] px-3 py-6 text-center text-sm text-[var(--ck-text-secondary)]">
                    No tasks here yet
                  </li>
                )}
              </ul>
            </section>
          );
        })}
      </div>
    </div>
  );
}

interface TaskCardProps {
  task: AgentState["tasks"][0];
  assignedUser?: AgentState["users"][0];
}

function TaskCard({ task, assignedUser }: TaskCardProps) {
  return (
    <article className="rounded-[var(--ck-radius-card)] bg-[var(--ck-surface-container)] p-3 shadow-[var(--ck-elevation-sm)]">
      <h4 className="text-sm font-semibold text-[var(--ck-text-primary)]">
        {task.name}
      </h4>
      {task.description && task.description !== task.name && (
        <p className="mt-1 text-sm leading-5 text-[var(--ck-text-secondary)]">
          {task.description}
        </p>
      )}
      <div className="mt-3 flex items-center gap-2 text-xs text-[var(--ck-text-secondary)]">
        {assignedUser ? (
          <>
            <Avatar
              name={assignedUser.name}
              image={assignedUser.image}
              size="sm"
            />
            <span className="truncate">
              <span className="font-medium text-[var(--ck-text-primary)]">
                {assignedUser.name}
              </span>{" "}
              · {assignedUser.role}
            </span>
          </>
        ) : (
          <span>Unassigned</span>
        )}
      </div>
    </article>
  );
}
