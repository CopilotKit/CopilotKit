import type {
  McpUiDownloadFileRequest,
  McpUiDownloadFileResult,
} from "@modelcontextprotocol/ext-apps";
import type { FetchedResource } from "./session";

const MAX_FILES = 10;
const MAX_BYTES = 50 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 60_000;
// A widget cannot stack prompts, including over another widget's prompt.
const pendingDocuments = new WeakSet<Document>();

export function supportsFileDownloads(document: Document): boolean {
  return (
    typeof document.createElement("dialog").showModal === "function" &&
    typeof URL.createObjectURL === "function" &&
    typeof URL.revokeObjectURL === "function"
  );
}

function filename(value: string): string {
  let name = value;
  try {
    name = new URL(value).pathname.split("/").pop() || "download";
  } catch {
    // ResourceLink.name need not be a URI.
  }
  try {
    name = decodeURIComponent(name);
  } catch {
    // A literal percent sign is a valid filename character.
  }
  name = name
    .replace(/[\\/<>:"|?*\p{Cc}\p{Cf}]/gu, "_")
    .replace(/^[.\s]+/, "")
    // Bound the suffix scan: an internal whitespace run followed by text can
    // otherwise cause quadratic backtracking before the prompt is displayed.
    .slice(0, 200)
    .replace(/[.\s]+$/, "");
  return !name || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)
    ? "download"
    : name;
}

function resourceBlob(resource: FetchedResource): Blob {
  if (typeof resource.text === "string") {
    if (resource.text.length > MAX_BYTES) throw new Error("File too large");
    return new Blob([resource.text], {
      type: resource.mimeType || "text/plain;charset=utf-8",
    });
  }
  if (typeof resource.blob !== "string") throw new Error("Missing file data");
  // Check before decoding, so oversized base64 cannot allocate another copy.
  if (resource.blob.length > Math.ceil(MAX_BYTES / 3) * 4) {
    throw new Error("File too large");
  }
  const binary = atob(resource.blob);
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  return new Blob([bytes], {
    type: resource.mimeType || "application/octet-stream",
  });
}

function confirmDownload(
  document: Document,
  names: string[],
  source: string,
  signal: AbortSignal,
): Promise<boolean> {
  return new Promise((resolve) => {
    const dialog = document.createElement("dialog");
    dialog.setAttribute("aria-label", "Download files");
    dialog.style.cssText =
      "max-width:min(28rem,90vw);max-height:80vh;overflow:auto;padding:1.5rem;border:1px solid;border-radius:.5rem;font:inherit;color:CanvasText;background:Canvas";
    const title = document.createElement("h2");
    title.textContent = "Download files?";
    const origin = document.createElement("p");
    origin.textContent = `MCP app: ${source}`;
    origin.style.overflowWrap = "anywhere";
    const list = document.createElement("ul");
    list.style.overflowWrap = "anywhere";
    for (const name of names) {
      const item = document.createElement("li");
      item.textContent = name;
      list.append(item);
    }
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.textContent = "Cancel";
    cancel.autofocus = true;
    const accept = document.createElement("button");
    accept.type = "button";
    accept.textContent = "Download";
    accept.style.marginInlineStart = ".75rem";
    let finished = false;
    const finish = (approved: boolean) => {
      if (finished) return;
      finished = true;
      signal.removeEventListener("abort", abort);
      if (dialog.open) dialog.close();
      dialog.remove();
      resolve(approved);
    };
    const abort = () => finish(false);
    cancel.addEventListener("click", () => finish(false));
    accept.addEventListener("click", () => finish(true));
    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      finish(false);
    });
    dialog.addEventListener("close", () => finish(false));
    signal.addEventListener("abort", abort, { once: true });
    dialog.append(title, origin, list, cancel, accept);
    document.body.append(dialog);
    try {
      if (signal.aborted) finish(false);
      else dialog.showModal();
    } catch {
      finish(false);
    }
  });
}

/** Release our wait on cancellation even if a server read does not settle. */
function abortableRead(
  read: Promise<FetchedResource>,
  signal: AbortSignal,
): Promise<FetchedResource> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new Error("Download cancelled"));
    signal.addEventListener("abort", abort, { once: true });
    read.then(
      (resource) => {
        signal.removeEventListener("abort", abort);
        resolve(resource);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
    if (signal.aborted) abort();
  });
}

/** Host-mediated exports. No file data or link URI is ever navigated to. */
export async function downloadMcpFiles(
  { contents }: McpUiDownloadFileRequest["params"],
  context: {
    document: Document;
    source: string;
    signals: AbortSignal[];
    isActive: () => boolean;
    readResource: (
      uri: string,
      signal: AbortSignal,
    ) => Promise<FetchedResource>;
  },
): Promise<McpUiDownloadFileResult> {
  const { document, signals, isActive } = context;
  if (
    !isActive() ||
    signals.some((signal) => signal.aborted) ||
    pendingDocuments.has(document) ||
    !supportsFileDownloads(document) ||
    contents.length === 0 ||
    contents.length > MAX_FILES
  ) {
    return { isError: true };
  }
  pendingDocuments.add(document);
  const controller = new AbortController();
  const abort = () => controller.abort();
  signals.forEach((signal) => signal.addEventListener("abort", abort));
  const timer = setTimeout(abort, REQUEST_TIMEOUT_MS);
  const active = () => !controller.signal.aborted && isActive();
  try {
    let size = 0;
    const prepare = (resource: FetchedResource) => {
      const blob = resourceBlob(resource);
      size += blob.size;
      if (size > MAX_BYTES) throw new Error("Download too large");
      return blob;
    };
    // Validate all embedded data before prompting or starting any downloads.
    const files = contents.map((item) => ({
      name: filename(item.type === "resource" ? item.resource.uri : item.name),
      blob: item.type === "resource" ? prepare(item.resource) : undefined,
      uri: item.type === "resource_link" ? item.uri : undefined,
    }));
    if (
      !(await confirmDownload(
        document,
        files.map((file) => file.name),
        context.source,
        controller.signal,
      )) ||
      !active()
    ) {
      return { isError: true };
    }
    // Resource links belong to this widget's MCP server. Resolve them through
    // resources/read, never through credentialed browser fetch or window.open.
    for (const file of files) {
      if (!active()) return { isError: true };
      if (file.uri !== undefined) {
        const resource = await abortableRead(
          context.readResource(file.uri, controller.signal),
          controller.signal,
        );
        if (!active() || resource.uri !== file.uri) return { isError: true };
        file.blob = prepare(resource);
      }
    }
    if (!active()) return { isError: true };
    for (const file of files) {
      if (!active()) return { isError: true };
      const url = URL.createObjectURL(file.blob!);
      const revoke = URL.revokeObjectURL.bind(URL);
      const anchor = document.createElement("a");
      try {
        anchor.href = url;
        anchor.download = file.name;
        document.body.append(anchor);
        anchor.click();
      } finally {
        anchor.remove();
        // Immediate revocation can race the browser consuming the download.
        setTimeout(() => revoke(url), 1000);
      }
    }
    return { isError: false };
  } catch {
    return { isError: true };
  } finally {
    clearTimeout(timer);
    signals.forEach((signal) => signal.removeEventListener("abort", abort));
    pendingDocuments.delete(document);
  }
}
