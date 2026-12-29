import { MCP_OPEN_LINK_BLOCKED_SCHEMES } from "./constants";

/**
 * Returns the URL to open, or `undefined` to refuse. Receiving the raw string
 * (not a parsed URL) lets a policy resolve relative links itself.
 */
export type McpAppOpenLinkPolicy = (url: string) => string | undefined;

/**
 * The MCP Apps link policy, shared by every frontend.
 *
 * Three independent rules, deliberately kept as ONE policy so a widget behaves
 * the same whichever framework hosts it:
 *
 * 1. **Scheme denylist**, not an allowlist. Only the schemes that execute script
 *    or render attacker-controlled HTML are refused (`javascript:`, `data:`,
 *    `vbscript:`, `blob:`, `file:`). Everything else is allowed, including
 *    app-defined deep links (`myapp:`, `whatsapp:`), which hand off to an OS
 *    handler rather than executing in the page. An allowlist could never
 *    enumerate those, and restricting to http/https would break them.
 * 2. **Embedded credentials refused** (`https://user:pw@host`): a widget must not
 *    hand the browser a URL carrying someone's credentials.
 * 3. **Path-relative links resolved** against the host document, so `/docs`,
 *    `./x` and `../x` open instead of failing URL parsing. Only those three
 *    forms: every string is technically a valid relative reference, so anything
 *    else stays refused rather than becoming a navigation on the host origin.
 *    This does mean a widget can reach a path of the HOST application - the same
 *    reach a normal anchor in the page would have.
 *
 * Rules 2 and 3 come from the Angular host, which enforced them before it moved
 * onto this session; rule 1 is the CopilotKit product decision (it matches the
 * Anthropic Software Directory policy: https origins plus owned custom URI
 * schemes). Merging them means no frontend overrides anything.
 */
export const denyDangerousSchemes: McpAppOpenLinkPolicy = (url) => {
  let parsed: URL;
  let absolute = true;
  try {
    parsed = new URL(url);
  } catch {
    // Not absolute. Resolve only what is unambiguously a path reference: per the
    // URL spec ANY string is a valid relative reference, so resolving blindly
    // would turn "not a url" into a navigation on the host origin.
    if (!/^(\/|\.\/|\.\.\/)/.test(url)) return undefined;
    absolute = false;
    try {
      parsed = new URL(url, window.location.href);
    } catch {
      return undefined;
    }
    // A leading "/" does not guarantee the resolution stays on the host: per the
    // URL spec a backslash is normalized to "/" inside the path of a
    // special-scheme base, so "/\evil.com" parses as a protocol-relative
    // authority and resolves to "http://evil.com/". Rule 3 promises a relative
    // link reaches a path of the HOST application, so require the origin to be
    // unchanged. Only reachable through the relative branch, so an absolute URL
    // is still handed back exactly as the widget wrote it.
    if (parsed.origin !== window.location.origin) return undefined;
  }
  if (MCP_OPEN_LINK_BLOCKED_SCHEMES.has(parsed.protocol)) return undefined;
  if (parsed.username || parsed.password) return undefined;
  // An absolute URL is handed back exactly as the widget wrote it: `href`
  // normalisation would rewrite it (adding a trailing slash, reserialising a
  // custom-scheme deep link). Only a relative link needs the resolved form,
  // since the raw string is not openable on its own.
  return absolute ? url : parsed.href;
};
