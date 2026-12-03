import type { AgentState } from "@/lib/state";
import { Avatar } from "./Avatar";

interface TeamSectionProps {
  state: AgentState;
}

export function TeamSection({ state }: TeamSectionProps) {
  const users = state?.users ?? [];

  return (
    <section aria-labelledby="team-members" className="min-w-0">
      <h3
        id="team-members"
        className="mb-2 text-sm font-medium text-[var(--ck-text-secondary)]"
      >
        Team Members
      </h3>
      {users.length === 0 ? (
        <p className="text-sm text-[var(--ck-text-secondary)]">
          No one on the team yet.
        </p>
      ) : (
        <ul className="flex flex-wrap gap-x-5 gap-y-3">
          {users.map((user) => (
            <li key={user.id} className="flex min-w-0 items-center gap-2">
              <Avatar name={user.name} image={user.image} size="md" />
              <div className="min-w-0">
                <div className="truncate text-sm font-medium text-[var(--ck-text-primary)]">
                  {user.name}
                </div>
                <div className="truncate text-xs text-[var(--ck-text-secondary)]">
                  {user.role}
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
