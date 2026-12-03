import { z } from "zod";
import { UserSchema, TaskSchema, tasks, users } from "./types";

export const AgentStateSchema = z.object({
  projectName: z.string(),
  projectDescription: z.string(),
  users: z.array(UserSchema),
  tasks: z.array(TaskSchema),
});

export type AgentState = z.infer<typeof AgentStateSchema>;

/** Create independent starter data for a new conversation. */
export function createInitialState(): AgentState {
  return {
    projectName: "My Project",
    projectDescription:
      "This is your new project, you can change the name and description at any time.",
    users: users.map((user) => ({ ...user })),
    tasks: tasks.map((task) => ({ ...task })),
  };
}

/** Seed only a new, empty state; never replace a hydrated or partial board. */
export function isEmptyState(value: unknown): boolean {
  return (
    value == null ||
    (typeof value === "object" &&
      !Array.isArray(value) &&
      Object.keys(value).length === 0)
  );
}

const StreamedStateSchema = z.object({
  projectName: z.string().catch("My Project"),
  projectDescription: z.string().catch(""),
  users: z.array(z.unknown()).catch([]),
  tasks: z.array(z.unknown()).catch([]),
});

const warned = new Set<string>();

/**
 * Log each distinct problem once. The board reads state on every render, and
 * the same bad record would otherwise be reported each time.
 */
function warnOnce(message: string) {
  if (warned.has(message)) return;
  warned.add(message);
  console.warn(`[project board] ${message}`);
}

/** `id 3 "Ship it"` for a record with an id and name, else its JSON. */
function describeRecord(record: unknown): string {
  if (record && typeof record === "object") {
    const { id, name } = record as { id?: unknown; name?: unknown };
    const parts = [
      id !== undefined ? `id ${JSON.stringify(id)}` : "",
      typeof name === "string" ? `"${name}"` : "",
    ].filter(Boolean);
    if (parts.length > 0) return parts.join(" ");
  }
  return JSON.stringify(record) ?? String(record);
}

function describeIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.join(".") || "value"}: ${issue.message}`)
    .join("; ");
}

/** Keep the records that validate, and say which ones were left off the board. */
function validRecords<T>(
  records: unknown[],
  schema: z.ZodType<T>,
  kind: string,
): T[] {
  return records.flatMap((record) => {
    const result = schema.safeParse(record);
    if (result.success) return [result.data];
    warnOnce(
      `Left ${kind} ${describeRecord(record)} off the board: ${describeIssues(result.error)}`,
    );
    return [];
  });
}

/** Validate each streamed record so incomplete tool arguments cannot crash the board. */
export function readAgentState(value: unknown): AgentState {
  if (isEmptyState(value)) return createInitialState();
  const parsed = StreamedStateSchema.safeParse(value);
  if (!parsed.success) {
    warnOnce(
      `Agent state is not an object (${describeRecord(value)}); showing an empty board.`,
    );
    return {
      projectName: "My Project",
      projectDescription: "",
      users: [],
      tasks: [],
    };
  }

  // The schema swaps a missing or mistyped field for its default; say so.
  const raw = value as Record<string, unknown>;
  const defaulted = (
    ["projectName", "projectDescription", "users", "tasks"] as const
  ).filter((key) =>
    key === "users" || key === "tasks"
      ? !Array.isArray(raw[key])
      : typeof raw[key] !== "string",
  );
  if (defaulted.length > 0) {
    warnOnce(
      `Agent state has no valid ${defaulted.join(", ")}; the board shows defaults instead.`,
    );
  }

  return {
    ...parsed.data,
    users: validRecords(parsed.data.users, UserSchema, "team member"),
    tasks: validRecords(parsed.data.tasks, TaskSchema, "task"),
  };
}
