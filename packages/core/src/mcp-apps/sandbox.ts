/**
 * Sandbox flags for both the proxy frame and the widget frame.
 *
 * SEP-1865 grants `allow-same-origin` only together with a Sandbox that has a
 * different origin from the Host. The proxy is loaded via `srcdoc`, which
 * inherits the host origin, so granting `allow-same-origin` here would give
 * the widget the host's cookies, storage and DOM. Without it the widget gets
 * an opaque origin and the postMessage relay still works.
 */
const SANDBOX_FLAGS = "allow-scripts allow-forms";

/**
 * The flags used before the safe default, kept only for
 * `allowSameOriginFallback`. Unsafe with a `srcdoc` proxy: the widget runs
 * with the host origin.
 */
const SAME_ORIGIN_SANDBOX_FLAGS = "allow-scripts allow-same-origin allow-forms";

/**
 * The `sandbox` attribute for the proxy and widget frames.
 *
 * @param allowSameOriginFallback Restore `allow-same-origin`. Unsafe: the
 *   widget then runs with the host's origin. See `McpAppSessionOptions`.
 */
export function ɵmcpAppSandboxFlags(allowSameOriginFallback = false): string {
  return allowSameOriginFallback ? SAME_ORIGIN_SANDBOX_FLAGS : SANDBOX_FLAGS;
}

/**
 * A CSP host source: optional scheme, host (a leading `*.` allowed), optional
 * port and path. The domains come from the MCP server, so anything else (a
 * space, quote, `;`, `,`, `&` or `<`) could end the policy or the `<meta>` tag
 * early. The path allows CSP's own path characters, such as `+` and `@`.
 */
const CSP_HOST_SOURCE =
  /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:\*\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*(?::(?:\d+|\*))?(?:\/[\w.~%/!$()*+=:@-]*)?$/i;

/**
 * The `_meta.ui.csp` origins a resource declares (SEP-1865). Each list is
 * filtered with {@link CSP_HOST_SOURCE}; an empty or missing list allows
 * nothing beyond the proxy's base policy.
 */
export interface SandboxCspDomains {
  /** Origins the widget may `fetch`/WebSocket/beacon to (`connect-src`). */
  connectDomains?: string[];
  /**
   * Origins for scripts, images, stylesheets, fonts and media (`script-src`,
   * `img-src`, `style-src`, `font-src`, `media-src`).
   */
  resourceDomains?: string[];
  /** Origins the widget may embed in nested frames (`frame-src`). */
  frameDomains?: string[];
  /** Origins allowed for HTML base elements. */
  baseUriDomains?: string[];
}

/** The valid host sources in `domains`, each with a leading space. */
function hostSources(domains: unknown): string {
  if (!Array.isArray(domains)) return "";
  return domains
    .filter(
      (domain): domain is string =>
        typeof domain === "string" && CSP_HOST_SOURCE.test(domain),
    )
    .map((domain) => " " + domain)
    .join("");
}

/**
 * Build the sandbox-proxy HTML document loaded into the outer iframe.
 *
 * The proxy relays postMessage between the host and the inner sandboxed widget
 * and announces `ui/notifications/sandbox-proxy-ready` once ready. The host
 * sends the widget HTML and its frame's sandbox flags in
 * `sandbox-resource-ready`; the template default is the safe one. Messages
 * from the widget whose method starts with `ui/notifications/sandbox-` are
 * reserved for the proxy (spec item 6) and are not relayed, so a widget cannot
 * forge the handshake.
 *
 * The relay is bound to the widget document the host sent. The proxy adds a
 * small script to that document that reports `beforeunload`/`pagehide`
 * (`ui/notifications/sandbox-widget-unloading`), which fires before a
 * navigation's request starts, so before any later document can run. The
 * proxy removes the frame and relays nothing more in either direction when:
 * that report arrives, the frame loads a second document (a link, a redirect,
 * `location=`), or a message carries an origin other than the one the
 * widget's first message had. A page the widget navigated to never reaches
 * the bridge. The sandbox flags carry over to the new page, so without
 * `allow-same-origin` its origin is opaque too: the origin check alone cannot
 * tell it from the widget, which is why the unload report and load count exist.
 *
 * The CSP denies by default (SEP-1865): `connect-src` and `frame-src` allow
 * only the resource's `connectDomains` and `frameDomains`, and `'none'` when
 * it declares none. `img-src`, `style-src`, `font-src` and `media-src` allow
 * no remote host but the resource's `resourceDomains` (also added to
 * `script-src`) and `'self'`. In this sandbox `'self'` is the host page's own
 * origin. Form submission, plugins and undeclared resource types are blocked.
 *
 * @param csp The resource's `_meta.ui.csp`. A plain array is read as
 *   `resourceDomains`, as before.
 * @returns The complete sandbox-proxy HTML document as a string.
 */
export function buildSandboxHTML(csp?: string[] | SandboxCspDomains): string {
  const domains: SandboxCspDomains = Array.isArray(csp)
    ? { resourceDomains: csp }
    : (csp ?? {});
  const resourceSrc = hostSources(domains.resourceDomains);
  const scriptSrc = "'self' 'unsafe-inline'" + resourceSrc;
  const connectSrc = hostSources(domains.connectDomains).trim() || "'none'";
  const baseUri = hostSources(domains.baseUriDomains).trim() || "'self'";
  const frameSrc = hostSources(domains.frameDomains).trim() || "'none'";

  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; object-src 'none'; img-src 'self' data:${resourceSrc}; media-src 'self' data:${resourceSrc}; font-src 'self' data:${resourceSrc}; script-src ${scriptSrc}; style-src 'self' 'unsafe-inline'${resourceSrc}; connect-src ${connectSrc}; frame-src ${frameSrc}; form-action 'none'; base-uri ${baseUri};" />
<style>html,body{margin:0;padding:0;height:100%;width:100%;overflow:hidden}*{box-sizing:border-box}iframe{background-color:transparent;border:none;padding:0;overflow:hidden;width:100%;height:100%}</style>
</head>
<body>
<script>
if(window.self===window.top){throw new Error("This file must be used in an iframe.")}
const inner=document.createElement("iframe");
inner.style="width:100%;height:100%;border:none;";
inner.setAttribute("sandbox","${SANDBOX_FLAGS}");
let handedOver=false;
let widgetOrigin=null;
let loads=0;
let closed=false;
const close=()=>{closed=true;inner.remove();};
const UNLOADING="ui/notifications/sandbox-widget-unloading";
const guard="<script>(()=>{const n=()=>parent.postMessage({jsonrpc:'2.0',method:'"+UNLOADING+"',params:{}},'*');addEventListener('beforeunload',n);addEventListener('pagehide',n);})()<\\/script>";
window.addEventListener("message",(event)=>{
if(closed)return;
if(event.source===window.parent){
if(event.data&&event.data.method==="ui/notifications/sandbox-resource-ready"){
if(handedOver)return;
const{html,sandbox}=event.data.params||{};
if(typeof html!=="string")return;
const flags=typeof sandbox==="string"?sandbox:"${SANDBOX_FLAGS}";
inner.setAttribute("sandbox",flags);
handedOver=true;
inner.addEventListener("load",()=>{if(++loads>1)close();});
const doctype=/^\\s*<!doctype[^>]*>/i.exec(html);
inner.srcdoc=doctype?doctype[0]+guard+html.slice(doctype[0].length):guard+html;
document.body.appendChild(inner);
}else if(handedOver&&inner.contentWindow){
inner.contentWindow.postMessage(event.data,"*");
}
}else if(handedOver&&event.source===inner.contentWindow){
if(widgetOrigin===null)widgetOrigin=event.origin;
else if(event.origin!==widgetOrigin){close();return;}
if(event.data&&event.data.method===UNLOADING){close();return;}
if(event.data&&typeof event.data.method==="string"&&event.data.method.startsWith("ui/notifications/sandbox-"))return;
window.parent.postMessage(event.data,"*");
}
});
window.parent.postMessage({jsonrpc:"2.0",method:"ui/notifications/sandbox-proxy-ready",params:{}},"*");
</script>
</body>
</html>`;
}

/** Load the trusted proxy and return the sandbox flags for the inner view. */
export function ɵloadMcpSandbox(
  iframe: HTMLIFrameElement,
  csp: SandboxCspDomains | undefined,
  settings: { useDataUrlProxy: boolean; allowSameOriginFallback: boolean },
): string {
  // A data URL gets its own origin. Never give allow-same-origin to
  // a host-origin srcdoc unless the caller opted into the legacy fallback.
  const sandbox = ɵmcpAppSandboxFlags(
    !settings.useDataUrlProxy && settings.allowSameOriginFallback,
  );
  iframe.setAttribute(
    "sandbox",
    settings.useDataUrlProxy ? "allow-scripts allow-same-origin" : sandbox,
  );
  // Cross-frontend MCP-apps surface contract: every frontend must expose the
  // sandbox iframe under the SAME testid so one shared probe (harness
  // `d5-mcp-apps`) and one shared e2e spec can assert the surface mounted
  // without per-frontend selectors.
  iframe.setAttribute("data-testid", "mcp-app-iframe");
  iframe.setAttribute("title", "Interactive MCP application");

  // The CSP comes from the resource's declared `_meta.ui.csp`; a directive
  // it leaves out is denied (see buildSandboxHTML).
  const proxy = buildSandboxHTML(csp);
  if (settings.useDataUrlProxy) {
    iframe.removeAttribute("srcdoc");
    iframe.src = "data:text/html;charset=utf-8," + encodeURIComponent(proxy);
  } else {
    iframe.srcdoc = proxy;
  }

  return sandbox;
}
