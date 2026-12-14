/**
 * Microsoft Graph file access for Teams CHANNEL messages.
 *
 * The Teams bot file API (the `file.download.info` attachment) only fires in a
 * 1:1 personal chat. In a channel the bot's inbound activity carries no file at
 * all — the upload lives in the team's SharePoint document library and is only
 * referenced from the channel *message*, which the bot doesn't receive inline.
 * So to chart "a CSV someone dropped in a channel" we go through Graph:
 *
 *   1. Acquire an app-only Graph token (client credentials — the same
 *      clientId/clientSecret/tenantId the adapter already uses for Teams).
 *   2. Read the channel message to find its file attachments
 *      (`GET /teams/{team}/channels/{channel}/messages/{id}` — app-only via the
 *      RSC permission `ChannelMessage.Read.Group`, declared in the app
 *      manifest; no tenant admin consent or protected-API approval needed).
 *   3. Resolve each referenced file via the `/shares` endpoint and download it
 *      only when it lives in the channel's own files drive (needs the
 *      `Files.Read.All` application permission + admin consent). The poster
 *      controls `contentUrl` and the app token can read every file in the
 *      tenant, so without this check a channel member could make the bot read
 *      (and the agent repeat) any file in the organisation.
 *
 * Returns nothing (with a note) when Graph isn't configured or a step fails, so
 * the bot degrades to asking the user to paste the data rather than crashing.
 */
import { decodeFileBytes, mimeFromName } from "./download-files.js";
import type { FileDeliveryConfig } from "./download-files.js";
import {
  DownloadBudget,
  downloadAttachment,
  downloadErrorMessage,
  readGraphJson,
} from "./attachment-download.js";
import {
  AttachmentDownloadError,
  parseAttachmentUrl,
} from "./attachment-url.js";
import type { AgentContentPart } from "@copilotkit/channels-ui";

/** The Microsoft credentials needed for an app-only Graph token. */
export interface GraphCredentials {
  clientId: string;
  clientSecret: string;
  tenantId: string;
}

/** Identifiers needed to read a channel message, pulled from the activity. */
export interface ChannelMessageRef {
  /** The team's Entra (AAD) group id — `channelData.team.aadGroupId`. */
  teamId: string;
  /** The channel thread id — `channelData.teamsChannelId`. */
  channelId: string;
  /** The inbound message id (`activity.id`). */
  messageId: string;
  /** Root message id when this is a reply; equals `messageId` for a top-level post. */
  rootId: string;
}

const GRAPH = "https://graph.microsoft.com/v1.0";

/** A file referenced from a channel message (a Graph `reference` attachment). */
interface GraphFileRef {
  name: string;
  contentUrl: string;
}

// One cached app token per client/tenant pair; Graph tokens last ~1h. Date.now
// is fine here (this is ordinary runtime code, not a replay-sensitive workflow
// script).
const cachedTokens = new Map<string, { token: string; expiresAt: number }>();

/** Acquire (and cache) an app-only Graph token via the client-credentials grant. */
async function acquireAppToken(
  creds: GraphCredentials,
  budget: DownloadBudget,
): Promise<string> {
  const now = Date.now();
  const cacheKey = `${creds.clientId}|${creds.tenantId}`;
  const cached = cachedTokens.get(cacheKey);
  if (cached && cached.expiresAt > now + 60_000) {
    return cached.token;
  }
  const body = new URLSearchParams({
    client_id: creds.clientId,
    client_secret: creds.clientSecret,
    scope: "https://graph.microsoft.com/.default",
    grant_type: "client_credentials",
  });
  const json = await budget.run(async (signal) => {
    const res = await fetch(
      `https://login.microsoftonline.com/${encodeURIComponent(creds.tenantId)}/oauth2/v2.0/token`,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
        signal,
        redirect: "error",
      },
    );
    if (!res.ok) {
      await res.body?.cancel();
      throw new AttachmentDownloadError(
        `Graph token request failed (HTTP ${res.status})`,
      );
    }
    return readGraphJson<{ access_token: string; expires_in: number }>(
      res,
      budget,
    );
  });
  if (
    typeof json.access_token !== "string" ||
    !Number.isFinite(json.expires_in)
  ) {
    throw new AttachmentDownloadError("invalid Graph token response");
  }
  cachedTokens.set(cacheKey, {
    token: json.access_token,
    expiresAt: now + json.expires_in * 1000,
  });
  return json.access_token;
}

/** Encode a sharing URL into a Graph `/shares` share id (`u!<base64url>`). */
function shareIdFor(url: string): string {
  const b64 = Buffer.from(url, "utf8").toString("base64");
  return "u!" + b64.replace(/=+$/, "").replace(/\//g, "_").replace(/\+/g, "-");
}

/** Reject `.`/`..` (which `encodeURIComponent` leaves intact) and encode the rest. */
function pathSegment(value: string): string {
  if (value === "." || value === "..")
    throw new AttachmentDownloadError("invalid channel-message identifier");
  return encodeURIComponent(value);
}

/** GET a fixed-origin Graph JSON resource within the message budget. */
async function graphGetJson<T>(
  url: string,
  token: string,
  budget: DownloadBudget,
  what: string,
): Promise<T> {
  budget.assertAvailable();
  return budget.run(async (signal) => {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal,
      redirect: "error",
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new AttachmentDownloadError(`${what} failed (HTTP ${res.status})`);
    }
    return readGraphJson<T>(res, budget);
  });
}

/** The id of the drive holding the channel's files (standard, private or shared). */
async function getChannelDriveId(
  ref: ChannelMessageRef,
  token: string,
  budget: DownloadBudget,
): Promise<string> {
  const folder = await graphGetJson<{
    parentReference?: { driveId?: unknown };
  }>(
    `${GRAPH}/teams/${pathSegment(ref.teamId)}/channels/${pathSegment(ref.channelId)}/filesFolder?$select=parentReference`,
    token,
    budget,
    "read channel files folder",
  );
  const driveId = folder.parentReference?.driveId;
  if (typeof driveId !== "string" || !driveId)
    throw new AttachmentDownloadError("channel files folder has no drive");
  return driveId;
}

/** The drive a shared file resolves to, or undefined when Graph doesn't say. */
async function getSharedItemDriveId(
  contentUrl: string,
  token: string,
  budget: DownloadBudget,
): Promise<string | undefined> {
  const item = await graphGetJson<{ parentReference?: { driveId?: unknown } }>(
    `${GRAPH}/shares/${shareIdFor(contentUrl)}/driveItem?$select=id,parentReference`,
    token,
    budget,
    "resolve shared file",
  );
  const driveId = item.parentReference?.driveId;
  return typeof driveId === "string" && driveId ? driveId : undefined;
}

/** Read a channel message and return its file-reference attachments. */
async function getMessageFileRefs(
  ref: ChannelMessageRef,
  token: string,
  budget: DownloadBudget,
): Promise<GraphFileRef[]> {
  // Token acquisition can consume the last bytes of the shared message budget.
  budget.assertAvailable();
  const channel = pathSegment(ref.channelId);
  const team = pathSegment(ref.teamId);
  const message = pathSegment(ref.messageId);
  const root = pathSegment(ref.rootId);
  const url =
    ref.rootId && ref.rootId !== ref.messageId
      ? `${GRAPH}/teams/${team}/channels/${channel}/messages/${root}/replies/${message}`
      : `${GRAPH}/teams/${team}/channels/${channel}/messages/${message}`;
  const msg = await budget.run(async (signal) => {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal,
      redirect: "error",
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new AttachmentDownloadError(
        `read channel message failed (HTTP ${res.status})`,
      );
    }
    return readGraphJson<{
      attachments?: Array<{
        contentType?: string;
        contentUrl?: string;
        name?: string;
      }>;
    }>(res, budget);
  });
  return (msg.attachments ?? [])
    .filter(
      (a): a is { contentType: string; contentUrl: string; name?: string } =>
        a.contentType === "reference" && typeof a.contentUrl === "string",
    )
    .map((a) => ({ name: a.name ?? "file", contentUrl: a.contentUrl }));
}

/**
 * Resolve a channel message's uploaded files into AG-UI content parts via
 * Graph. Returns `{ parts, notes }`; on any failure the parts are empty and a
 * note explains why (so the caller can tell the user to paste the data).
 */
export async function buildChannelFileContentParts(
  ref: ChannelMessageRef,
  creds: GraphCredentials,
  config: FileDeliveryConfig = {},
  budget: DownloadBudget = new DownloadBudget(config),
): Promise<{ parts: AgentContentPart[]; notes: string[] }> {
  const parts: AgentContentPart[] = [];
  const notes: string[] = [];

  let token: string;
  try {
    budget.assertAvailable();
    token = await acquireAppToken(creds, budget);
  } catch (err) {
    notes.push(`couldn't get a Graph token: ${downloadErrorMessage(err)}`);
    return { parts, notes };
  }

  let refs: GraphFileRef[];
  try {
    refs = await getMessageFileRefs(ref, token, budget);
  } catch (err) {
    notes.push(
      `couldn't read channel-message files via Graph (is ChannelMessage.Read.Group granted?): ${downloadErrorMessage(err)}`,
    );
    return { parts, notes };
  }

  const maxFiles = budget.maxFiles;
  const selected = refs.slice(0, maxFiles);
  if (selected.length === 0) return { parts, notes };

  let channelDriveId: string;
  try {
    channelDriveId = await getChannelDriveId(ref, token, budget);
  } catch (err) {
    notes.push(
      `couldn't locate this channel's files via Graph, so no attached file was read (is Files.Read.All granted?): ${downloadErrorMessage(err)}`,
    );
    return { parts, notes };
  }

  for (const f of selected) {
    let bytes: Buffer;
    try {
      parseAttachmentUrl(f.contentUrl);
      // Only files stored in this channel's drive: the poster controls the
      // URL, and the app-only token can read any file in the tenant.
      const driveId = await getSharedItemDriveId(f.contentUrl, token, budget);
      if (driveId !== channelDriveId) {
        notes.push(
          `skipped "${f.name}": only files stored in this channel's files can be read`,
        );
        continue;
      }
      bytes = await downloadAttachment(
        `${GRAPH}/shares/${shareIdFor(f.contentUrl)}/driveItem/content`,
        budget,
        token,
      );
    } catch (err) {
      notes.push(
        `skipped "${f.name}" (is Files.Read.All granted?): ${downloadErrorMessage(err)}`,
      );
      continue;
    }
    const mime = mimeFromName(f.name) ?? "application/octet-stream";
    const decoded = decodeFileBytes(f.name, mime, bytes, config);
    if ("note" in decoded) notes.push(decoded.note);
    else parts.push(decoded.part);
  }

  return { parts, notes };
}
