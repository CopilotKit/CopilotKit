import { useCopilotKit } from "@copilotkit/react-core/v2";
import { useEffect, useRef, useState } from "react";
import type { DeskAgentState } from "./agent";

const CACHE_KEY = "research-desk:thread-icons";

interface ThreadLike {
  id: string;
  updatedAt: string;
  lastRunAt?: string;
}

/** Icon names by thread id; null once a thread is known to have none. */
type IconMap = Record<string, string | null>;

function readCache(): IconMap {
  try {
    const parsed: unknown = JSON.parse(
      window.localStorage.getItem(CACHE_KEY) ?? "{}",
    );
    return parsed && typeof parsed === "object" ? (parsed as IconMap) : {};
  } catch {
    return {};
  }
}

/**
 * Reads the icon from a thread's stored state: the icon name, or null when
 * the thread has none yet or its state cannot be read.
 */
async function readIcon(
  runtimeUrl: string,
  headers: Record<string, string>,
  threadId: string,
): Promise<string | null> {
  const response = await fetch(
    `${runtimeUrl}/threads/${encodeURIComponent(threadId)}/state`,
    { headers },
  );
  if (!response.ok) return null;
  const body = (await response.json()) as {
    state?: DeskAgentState | null;
  } | null;
  const icon = body?.state?.icon;
  return typeof icon === "string" ? icon : null;
}

/**
 * The icon the agent picked for each thread. The agent writes it to the
 * thread's state on the first run; Intelligence keeps that state, so a thread
 * opened later still has its icon. Icons never change once picked, so each
 * thread's state is read at most until an icon turns up, then cached.
 *
 * CopilotKit has no client call that reads another thread's state, so this
 * asks the runtime's thread-state endpoint directly, with the provider's
 * runtime URL and headers.
 */
export function useThreadIcons(
  threads: readonly ThreadLike[],
  live?: { threadId: string; icon?: string },
) {
  const { copilotkit } = useCopilotKit();
  const [icons, setIcons] = useState<IconMap>({});
  const inFlight = useRef(new Set<string>());
  const lastChecked = useRef(new Map<string, string>());

  useEffect(() => setIcons(readCache()), []);

  // Keep the live thread's icon as soon as the agent picks it. This adjusts
  // state while rendering, so the new icon shows without an extra effect pass.
  if (live?.icon && icons[live.threadId] !== live.icon) {
    setIcons({ ...icons, [live.threadId]: live.icon });
  }

  useEffect(() => {
    if (Object.keys(icons).length)
      window.localStorage.setItem(CACHE_KEY, JSON.stringify(icons));
  }, [icons]);

  // One lookup per thread, deduplicated by the inFlight and lastChecked refs.
  // Each result merges into its own thread's key, so a late result is safe.
  // react-doctor-disable-next-line react-doctor/no-fetch-in-effect, react-doctor/no-set-state-after-await-in-effect -- see above; this example has no data-fetching layer
  useEffect(() => {
    const runtimeUrl = copilotkit.runtimeUrl;
    if (!runtimeUrl) return;
    const lookUp = async (threadId: string) => {
      try {
        const icon = await readIcon(runtimeUrl, copilotkit.headers, threadId);
        setIcons((current) => ({ ...current, [threadId]: icon }));
      } catch {
        // The icon stays unknown; the thread's next run checks again.
      } finally {
        inFlight.current.delete(threadId);
      }
    };
    for (const thread of threads) {
      const stamp = thread.lastRunAt ?? thread.updatedAt;
      if (icons[thread.id] || inFlight.current.has(thread.id)) continue;
      // A thread with no icon may still get one on its next run.
      if (lastChecked.current.get(thread.id) === stamp) continue;
      inFlight.current.add(thread.id);
      lastChecked.current.set(thread.id, stamp);
      void lookUp(thread.id);
    }
  }, [threads, icons, copilotkit]);

  return icons;
}
