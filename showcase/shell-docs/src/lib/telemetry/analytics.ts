// Client-side analytics, ported from shell-docs (posthog-provider.tsx,
// track-command-copy.ts, analytics-utils.ts). Where a control carried over
// from shell-docs, its event keeps shell-docs' name and property shape so the
// existing PostHog dashboards keep working. Events whose control the rebuild
// dropped (the page-prompt pill, the picker's community-frameworks link, the
// search modal's Intelligence CTA) are no longer sent.
//
// Safe to import anywhere: every function no-ops on the server.

import posthog from "posthog-js";
import { FRAMEWORKS } from "@/proto/data";
import { withBasePath } from "@/lib/base-path";

export type AnalyticsProperties = Record<string, unknown>;

// PostHog is initialized once the browser has its key (fetched after
// hydration), so events fired before that wait here and go out in order, with
// their original timestamps. Dropped if telemetry turns out to be disabled.
//
// The queue is also kept in sessionStorage, so an event still waiting when
// the tab leaves the page (a click on a link out of the docs) is sent by the
// next docs page view in the same tab. Storage holds every waiting event it
// could take; `pending` is this page view's own, each marked with whether
// storage took it.
const MAX_PENDING = 100;
const STORED_KEY = "cpk-docs-pending-events";
// A stored event older than this is dropped, so a tab left open for a long
// time does not report old clicks.
const MAX_STORED_AGE_MS = 30 * 60 * 1000;

type QueuedEvent = { name: string; props?: AnalyticsProperties; at: number };

let pending: (QueuedEvent & { stored: boolean })[] | null = [];

function isQueuedEvent(value: unknown): value is QueuedEvent {
  if (typeof value !== "object" || value === null) return false;
  const { name, props, at } = value as Record<string, unknown>;
  return (
    typeof name === "string" &&
    typeof at === "number" &&
    Number.isFinite(at) &&
    (props === undefined ||
      (typeof props === "object" && props !== null && !Array.isArray(props)))
  );
}

/**
 * The stored queue, without entries that are malformed or too old. Throws
 * when storage is missing or blocked, or holds something else.
 */
function readStored(): QueuedEvent[] {
  const raw = window.sessionStorage.getItem(STORED_KEY);
  const entries: unknown = raw === null ? [] : JSON.parse(raw);
  if (!Array.isArray(entries)) throw new Error("not a queue");
  const oldest = Date.now() - MAX_STORED_AGE_MS;
  return entries.filter(
    (entry): entry is QueuedEvent => isQueuedEvent(entry) && entry.at >= oldest,
  );
}

/** Add an event to the stored queue. False when storage did not take it. */
function store(event: QueuedEvent): boolean {
  try {
    const stored = readStored();
    if (stored.length >= MAX_PENDING) return false;
    stored.push(event);
    window.sessionStorage.setItem(STORED_KEY, JSON.stringify(stored));
    return true;
  } catch {
    return false;
  }
}

/** Empty the stored queue, returning its events: null when it can't be read. */
function takeStored(): QueuedEvent[] | null {
  let stored: QueuedEvent[] | null = null;
  try {
    stored = readStored();
  } catch {
    // Missing, blocked or corrupt: this page view's events go from memory.
  }
  try {
    window.sessionStorage.removeItem(STORED_KEY);
  } catch {
    // Nothing to clear, or no way to.
  }
  return stored;
}

/**
 * Send a PostHog event. Never throws: analytics must not break the page.
 */
export function trackEvent(name: string, props?: AnalyticsProperties): void {
  if (typeof window === "undefined") return;
  try {
    if (posthog.__loaded) {
      posthog.capture(name, props);
    } else if (pending && pending.length < MAX_PENDING) {
      const event: QueuedEvent = { name, props, at: Date.now() };
      pending.push({ ...event, stored: store(event) });
    }
  } catch {
    // Blocked or failed analytics must never interrupt the reader.
  }
}

/**
 * Initialize PostHog with shell-docs' settings, then flush queued events:
 * this page view's, and those an earlier page view in this tab left in
 * storage. An empty key means analytics is off in this environment: both
 * queues are dropped.
 */
export function initPostHog(key: string): void {
  if (typeof window === "undefined" || posthog.__loaded) return;
  if (key) {
    try {
      // A session handed over in the URL (e.g. from copilotkit.ai) continues.
      const sessionId = new URLSearchParams(window.location.search).get(
        "session_id",
      );
      posthog.init(key, {
        // Reverse-proxied through the docs host by the /ingest rewrites in
        // next.config.mjs, so blockers targeting *.i.posthog.com don't drop it.
        api_host: withBasePath("/ingest"),
        ui_host: "https://eu.posthog.com",
        person_profiles: "identified_only",
        bootstrap: sessionId ? { sessionID: sessionId } : undefined,
        // Pageviews are captured by <Telemetry />, per client navigation.
        capture_pageview: false,
        capture_dead_clicks: false,
        request_batching: true,
      });
    } catch (error) {
      if (process.env.NODE_ENV === "development") {
        console.warn("PostHog initialization failed:", error);
      }
    }
  }
  const queued = pending ?? [];
  pending = null;
  const stored = takeStored();
  if (!posthog.__loaded) return;
  // An event that storage took is sent from storage only. If it is gone from
  // there, another page view in this tab has sent it already (this page came
  // back from the back/forward cache), so it must not go out again.
  const events = stored
    ? [...stored, ...queued.filter((event) => !event.stored)]
    : queued;
  events.sort((a, b) => a.at - b.at);
  for (const event of events) {
    try {
      posthog.capture(event.name, event.props, {
        timestamp: new Date(event.at),
      });
    } catch {
      // Ignore; see trackEvent.
    }
  }
}

/** PostHog's `$pageview`, with the URL normalized as shell-docs did. */
export function trackPageview(pathname: string): void {
  if (typeof window === "undefined" || !posthog.__loaded) return;
  try {
    const path =
      pathname === "/" || !pathname ? "/" : pathname.replace(/\/$/, "");
    posthog.capture("$pageview", {
      $current_url: `${window.location.origin}${path}`,
    });
  } catch (error) {
    if (process.env.NODE_ENV === "development") {
      console.warn("PostHog capture failed:", error);
    }
  }
}

/**
 * The current PostHog session id, for handing the session to another
 * CopilotKit property in a link's `session_id` param. Undefined until PostHog
 * is up (or when analytics is off).
 */
export function getPostHogSessionId(): string | undefined {
  if (typeof window === "undefined" || !posthog.__loaded) return undefined;
  try {
    return posthog.get_session_id() || undefined;
  } catch {
    return undefined;
  }
}

const KNOWN_INSTALL_TYPES = [
  "npx",
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "pip",
  "uv",
  "poetry",
  "cargo",
  "go",
  "docker",
  "curl",
  "brew",
  "helm",
  "kubectl",
  "make",
  "bash",
  "sh",
] as const;

export type InstallType = (typeof KNOWN_INSTALL_TYPES)[number] | "code";

function inferInstallType(command: string): InstallType {
  const firstToken = command.trim().split(/\s+/)[0]?.toLowerCase();
  if (!firstToken) return "code";
  return (KNOWN_INSTALL_TYPES as readonly string[]).includes(firstToken)
    ? (firstToken as InstallType)
    : "code";
}

export type TrackCommandCopyArgs = {
  command: string;
  location?: string;
};

/** `cli_command_copied`, fired for every clipboard copy on the site. */
export function trackCommandCopy({ command, location }: TrackCommandCopyArgs) {
  const trimmed = command.trim();
  if (!trimmed) return;
  trackEvent("cli_command_copied", {
    install_type: inferInstallType(trimmed),
    ...(location ? { location } : {}),
  });
}

const FRAMEWORK_IDS = new Set(FRAMEWORKS.map((f) => f.id));

/**
 * Canonicalize a URL for analytics: `/integrations/<framework>/...` becomes
 * `/<framework>/...` for known frameworks, and trailing slashes go (except on
 * the root).
 */
export function normalizeUrl(url: string): string {
  if (!url) return url;

  const segments = url.split("/").filter(Boolean);
  if (
    segments[0] === "integrations" &&
    segments.length > 1 &&
    FRAMEWORK_IDS.has(segments[1])
  ) {
    const rest = segments.slice(2).join("/");
    return `/${segments[1]}${rest ? `/${rest}` : ""}`;
  }

  return url === "/" ? "/" : url.replace(/\/$/, "");
}

/** Alias of `normalizeUrl`, for analytics call sites. */
export function normalizePathnameForAnalytics(pathname: string): string {
  return normalizeUrl(pathname);
}
