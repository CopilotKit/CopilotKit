/**
 * Runtime proxy for the showcase-harness ops HTTP API.
 *
 * The Status tab (`src/lib/ops-api.ts`) and the Compatibility tab
 * (`src/hooks/use-compatibility-snapshot.ts`) fetch `/api/ops/*` as a
 * same-origin path. This Route Handler forwards those requests, at
 * REQUEST time, to the harness at `${OPS_BASE_URL}/api/*`.
 *
 * Why a Route Handler and not a `next.config.ts` rewrite:
 *   `rewrites()` is evaluated by `next build` and frozen into the prebuilt
 *   Docker image. The shared CI build bakes a placeholder (`http://ops.invalid`)
 *   to satisfy the build, so every deploy of the single `:latest` image
 *   proxied to a dead host regardless of its runtime `OPS_BASE_URL`. By
 *   reading `process.env.OPS_BASE_URL` inside the handler — forced dynamic so
 *   Next.js never statically caches it — each Railway environment resolves its
 *   own harness URL from the same image, with no rebuild.
 *
 * Same-origin (vs. a direct cross-origin browser call) is still required
 * because the harness has no CORS allowlist, and it keeps the harness URL
 * out of the client bundle.
 *
 * Path mapping: the client calls `/api/ops/probes`, which arrives here as
 * `path = ["probes"]` and is proxied to `${OPS_BASE_URL}/api/probes`. The
 * harness serves its endpoints under `/api/*`, so the proxied prefix is a
 * single `/api` — never doubled, never dropped.
 */
import type { NextRequest } from "next/server";

// Read OPS_BASE_URL per request from the live process env. force-dynamic +
// revalidate 0 guarantee this handler is never statically optimized or
// cached, so the value is resolved at runtime on every request rather than
// frozen at build time.
export const dynamic = "force-dynamic";
export const revalidate = 0;
// The handler proxies arbitrary harness routes (incl. POST trigger) and must
// run on the Node.js runtime so it can read the full process env.
export const runtime = "nodejs";

/**
 * Resolve the harness base URL from the runtime env. Returns `null` (rather
 * than throwing, as the old build-time guard did) so the handler can answer
 * with a clear 503 instead of crashing the request — the wiring bug is then
 * visible in the response, not a build failure.
 */
function resolveOpsBaseUrl(): string | null {
  // Read the non-public `OPS_BASE_URL` only. The `NEXT_PUBLIC_*`-prefixed
  // alternate is intentionally NOT consulted here: it is banned in shell
  // source by the `copilotkit/no-public-env-shell-read` oxlint rule (a
  // `NEXT_PUBLIC_*` read is the build-freeze footgun this whole change
  // exists to remove). `OPS_BASE_URL` is the canonical runtime var per
  // showcase/RAILWAY.md. This handler is its only reader; runtime-config.ts
  // does not read it.
  const raw = process.env.OPS_BASE_URL;
  if (!raw) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  // Strip trailing slashes so we never produce `https://host//api/...`
  // (some servers reject the double slash). Mirrors the normalization in
  // `src/lib/ops-api.ts:resolveBaseUrl`.
  return trimmed.replace(/\/+$/, "");
}

/**
 * Build the upstream harness URL for an incoming `/api/ops/*` request.
 * `pathSegments` is the `[...path]` capture (e.g. `["probes", "<id>"]`),
 * which maps to `${base}/api/<segments>` plus the original query string.
 */
function buildUpstreamUrl(
  base: string,
  pathSegments: string[],
  search: string,
): string {
  const encoded = pathSegments
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `${base}/api/${encoded}${search}`;
}

/**
 * The harness requires `Authorization: Bearer $OPS_READ_TOKEN` on every
 * GET/HEAD under `/api/*`. The token is server-only: it is read here at
 * request time and never reaches the browser.
 *
 * Only the reads the dashboard actually makes get the token (the consumer is
 * named next to each pattern). A GET/HEAD to any other path is forwarded
 * with no Authorization at all (a browser-sent one is dropped), so the
 * harness answers 401 and this proxy does not open the rest of the harness
 * read surface to the public; the first such read is logged once. An
 * allowlisted read while `OPS_READ_TOKEN` is unset, blank, or not a valid
 * header value gets a 503 from this proxy (see `readTokenMisconfigured`),
 * not a forwarded 401.
 */
const READ_PATH_ALLOWLIST: readonly RegExp[] = [
  /^probes$/, // Status tab (ops-api.ts)
  /^probes\/[^/]+$/, // Status tab (ops-api.ts)
  /^runs$/, // Status tab (ops-api.ts)
  /^runs\/[^/]+$/, // Status tab (ops-api.ts)
  /^runs\/[^/]+\/[^/]+$/, // Status tab (ops-api.ts)
  /^compatibility$/, // Compatibility tab (use-compatibility-snapshot.ts)
];

const DOT_SEGMENTS = new Set(["", ".", ".."]);

/**
 * True for an empty or dot segment, and for a segment that one more decode
 * of `%2e` turns into a dot segment (`%2e%2e`). A dot segment would be
 * resolved upstream (`runs/../matrix` -> `/api/matrix`, or `../webhooks` ->
 * outside `/api`), so `proxy()` refuses it for every method.
 */
function isDotSegment(segment: string): boolean {
  return (
    DOT_SEGMENTS.has(segment) || DOT_SEGMENTS.has(segment.replace(/%2e/gi, "."))
  );
}

/**
 * A segment may earn the read token only if it maps one-to-one to a single
 * harness path segment. Next decodes the catch-all once, so `..%2Fmatrix`
 * arrives as the ONE segment `../matrix`: it would match the allowlist's
 * segment count only after a join, so any `/` or `\` in a segment rejects
 * it. A segment that one more decode turns into a separator (`%2F`, `%5C`)
 * is rejected too. A literal `%` is allowed (an id like `load-50%` arrives
 * as `load-50%`), because only the escapes above can decode to a separator
 * or a dot.
 */
function isExactSegment(segment: string): boolean {
  return !isDotSegment(segment) && !/[/\\]|%2f|%5c/i.test(segment);
}

function isAllowlistedRead(pathSegments: string[]): boolean {
  if (!pathSegments.every(isExactSegment)) return false;
  const joined = pathSegments.join("/");
  return READ_PATH_ALLOWLIST.some((pattern) => pattern.test(joined));
}

type ReadTokenConfig =
  | { state: "ok"; authorization: string }
  | { state: "unset" | "blank" | "invalid" };

/**
 * True when `value` is non-empty and every character is visible ASCII
 * (0x21-0x7E).
 *
 * COPY of `isVisibleAsciiToken` in showcase/harness/src/http/auth.ts, the
 * source of truth for the token character rule. The dashboard is a separate
 * package, so it cannot import it; change both together. The harness
 * refuses to boot with a token outside this rule, so a dashboard value
 * outside it can never match: Latin-1, NEL and inner SP/TAB would be sent
 * and get 401, and control characters and DEL make undici's fetch throw at
 * send time.
 */
function isVisibleAsciiToken(value: string): boolean {
  if (value.length === 0) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x21 || code > 0x7e) return false;
  }
  return true;
}

/**
 * Resolve the read token per request. Unset and set-but-blank are kept apart
 * so the log says which one it is; the harness refuses to boot on a blank
 * value, so the dashboard treats blank as misconfigured too, not as "send no
 * token". "invalid" means the trimmed value has a character outside visible
 * ASCII, the rule the harness applies at boot (see `isVisibleAsciiToken`).
 */
function resolveOpsReadToken(): ReadTokenConfig {
  const raw = process.env.OPS_READ_TOKEN;
  if (raw === undefined) return { state: "unset" };
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { state: "blank" };
  if (!isVisibleAsciiToken(trimmed)) return { state: "invalid" };
  return { state: "ok", authorization: `Bearer ${trimmed}` };
}

const READ_TOKEN_PROBLEMS: Record<
  Exclude<ReadTokenConfig["state"], "ok">,
  string
> = {
  unset: "OPS_READ_TOKEN is unset",
  blank: "OPS_READ_TOKEN is set but blank",
  invalid:
    "OPS_READ_TOKEN is invalid: it has a character outside visible ASCII " +
    "(0x21-0x7E), such as a space, TAB, control character or non-ASCII " +
    "character, which the harness also refuses",
};

const READ_TOKEN_FIX =
  "Set OPS_READ_TOKEN in the dashboard's environment to the harness's " +
  "value: the Railway service variable on a deploy, or your shell or " +
  "docker-compose.local.yml when you run it locally (see " +
  "showcase/harness/README.md).";

// Each kind of proxy problem is logged once per process, not on every
// dashboard poll.
type ProxyLogKind =
  | Exclude<ReadTokenConfig["state"], "ok">
  | "upstream-rejected-token"
  | "read-not-allowlisted";
const loggedKinds = new Set<ProxyLogKind>();

function firstTime(kind: ProxyLogKind): boolean {
  if (loggedKinds.has(kind)) return false;
  loggedKinds.add(kind);
  return true;
}

function readTokenMisconfigured(
  state: Exclude<ReadTokenConfig["state"], "ok">,
): Response {
  const problem = READ_TOKEN_PROBLEMS[state];
  if (firstTime(state)) {
    // eslint-disable-next-line no-console
    console.error(
      `[shell-dashboard ops-proxy] FATAL-CONFIG: ${problem}; harness reads ` +
        `return 503. ${READ_TOKEN_FIX}`,
    );
  }
  return Response.json(
    {
      error:
        `${problem} — the ops proxy cannot authenticate harness reads. ` +
        READ_TOKEN_FIX,
    },
    { status: 503 },
  );
}

// Hop-by-hop and host-specific headers must NOT be forwarded to the upstream
// (host would point fetch at the wrong origin; connection/length are managed
// by the fetch/runtime layer). Everything else (content-type, accept, etc.) is
// copied so JSON negotiation reaches the harness intact. `authorization` is
// copied here too, but only writes keep it (the POST trigger token): for
// GET/HEAD `proxy()` deletes it and attaches the read token itself.
const STRIPPED_REQUEST_HEADERS = new Set([
  "host",
  "connection",
  "content-length",
  "transfer-encoding",
  "accept-encoding",
]);

// Strip the upstream's content-encoding/length when relaying back — `fetch`
// has already decoded the body, so re-advertising the original encoding would
// corrupt the client-visible response.
const STRIPPED_RESPONSE_HEADERS = new Set([
  "content-encoding",
  "content-length",
  "transfer-encoding",
  "connection",
]);

async function proxy(
  req: NextRequest,
  pathSegments: string[],
): Promise<Response> {
  // Every method: `encodeURIComponent` keeps `.` and `..` as they are, so a
  // dot segment would be resolved by fetch's URL parser and could leave
  // `${OPS_BASE_URL}/api` (`../webhooks/deploy`). Real Next resolves dot
  // segments before routing, so this is a second line of defense.
  if (pathSegments.some(isDotSegment)) {
    return Response.json(
      { error: "ops proxy path has an empty or dot segment" },
      { status: 400 },
    );
  }

  const base = resolveOpsBaseUrl();
  if (!base) {
    return Response.json(
      {
        error:
          "OPS_BASE_URL is not set on this deploy — the ops proxy cannot reach " +
          "showcase-harness. Set OPS_BASE_URL on the Railway service (see " +
          "showcase/RAILWAY.md).",
      },
      { status: 503 },
    );
  }

  const url = new URL(req.url);
  const upstreamUrl = buildUpstreamUrl(base, pathSegments, url.search);

  const headers = new Headers();
  req.headers.forEach((value, key) => {
    if (!STRIPPED_REQUEST_HEADERS.has(key.toLowerCase())) {
      headers.set(key, value);
    }
  });

  // GET/HEAD requests must not carry a body. For other methods, stream the
  // incoming body through to the harness (covers the POST trigger payload).
  const method = req.method.toUpperCase();
  const hasBody = method !== "GET" && method !== "HEAD";

  // Reads: the proxy, not the browser, decides the credential. Drop any
  // client-sent Authorization and attach the server-side read token only
  // for the allowlisted dashboard reads (Status and Compatibility tabs); an
  // allowlisted read with a misconfigured token is answered 503 here
  // instead of being forwarded. Writes (POST/PUT/...) keep the caller's own
  // Authorization untouched and never get the read token.
  let sentReadToken = false;
  if (!hasBody) {
    headers.delete("authorization");
    if (isAllowlistedRead(pathSegments)) {
      const readToken = resolveOpsReadToken();
      if (readToken.state !== "ok") {
        return readTokenMisconfigured(readToken.state);
      }
      headers.set("authorization", readToken.authorization);
      sentReadToken = true;
    } else if (firstTime("read-not-allowlisted")) {
      // The harness answers this tokenless read with 401, which looks like
      // a token problem. Say here that the path is the cause.
      // eslint-disable-next-line no-console
      console.warn(
        `[shell-dashboard ops-proxy] ${method} /api/ops/` +
          `${JSON.stringify(pathSegments.join("/"))} is not on the read ` +
          `allowlist, so it goes to the harness with no read token and gets ` +
          `401. Add it to READ_PATH_ALLOWLIST in ` +
          `src/app/api/ops/[...path]/route.ts if the dashboard needs it. ` +
          `Logged once; later paths are not logged.`,
      );
    }
  }

  let upstreamResponse: Response;
  try {
    upstreamResponse = await fetch(upstreamUrl, {
      method,
      headers,
      body: hasBody ? await req.arrayBuffer() : undefined,
      // Never let Next.js or the platform cache the proxied response — the
      // Status tab polls live data and must see current harness state.
      cache: "no-store",
      redirect: "manual",
    });
  } catch (err) {
    // Upstream unreachable (DNS/connection failure). Surface a 502 with the
    // target so the failure is attributable instead of a generic 500.
    const message = err instanceof Error ? err.message : String(err);
    return Response.json(
      { error: `ops proxy failed to reach ${upstreamUrl}: ${message}` },
      { status: 502 },
    );
  }

  if (
    sentReadToken &&
    upstreamResponse.status === 401 &&
    firstTime("upstream-rejected-token")
  ) {
    // eslint-disable-next-line no-console
    console.error(
      `[shell-dashboard ops-proxy] FATAL-CONFIG: the harness answered 401 ` +
        `to the dashboard's OPS_READ_TOKEN (${method} /api/ops/` +
        `${JSON.stringify(pathSegments.join("/"))}). The two services have different ` +
        `values, or the harness has none. ${READ_TOKEN_FIX}`,
    );
  }

  // Relay the upstream status + body, copying through headers except the
  // encoding/length ones that fetch has already resolved.
  const responseHeaders = new Headers();
  upstreamResponse.headers.forEach((value, key) => {
    if (!STRIPPED_RESPONSE_HEADERS.has(key.toLowerCase())) {
      responseHeaders.set(key, value);
    }
  });

  return new Response(upstreamResponse.body, {
    status: upstreamResponse.status,
    statusText: upstreamResponse.statusText,
    headers: responseHeaders,
  });
}

type RouteContext = { params: Promise<{ path: string[] }> };

export async function GET(
  req: NextRequest,
  ctx: RouteContext,
): Promise<Response> {
  const { path } = await ctx.params;
  return proxy(req, path);
}

export async function POST(
  req: NextRequest,
  ctx: RouteContext,
): Promise<Response> {
  const { path } = await ctx.params;
  return proxy(req, path);
}

export async function PUT(
  req: NextRequest,
  ctx: RouteContext,
): Promise<Response> {
  const { path } = await ctx.params;
  return proxy(req, path);
}

export async function PATCH(
  req: NextRequest,
  ctx: RouteContext,
): Promise<Response> {
  const { path } = await ctx.params;
  return proxy(req, path);
}

export async function DELETE(
  req: NextRequest,
  ctx: RouteContext,
): Promise<Response> {
  const { path } = await ctx.params;
  return proxy(req, path);
}
