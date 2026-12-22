export * from "./types";
export * from "./utils";
export * from "./constants";
// Only browser-safe telemetry helpers live here. The runtime owns its
// telemetry client (`packages/runtime/src/runtime/telemetry`), so this package
// imports no Node-only analytics SDK (#4151).
export { isTelemetryDisabled } from "./telemetry/telemetry-disabled";
export * from "./telemetry/sampling";
// Pure string classification with no imports, so it carries no runtime edge
// into browser builds — same reasoning as `sampling` above.
export * from "./telemetry/model-host";
export {
  firstNonBlankTelemetryId,
  lambdaClient,
  parseTelemetryIdFromLicense,
  parseAndWarnTelemetryId,
} from "./telemetry/lambda-client";
export type { LambdaSendOptions } from "./telemetry/lambda-client";
export * from "./debug";
export * from "./standard-schema";
export * from "./attachments";
// Stand-ins for the 1.x exports that 2.0 removed: each one fails with the
// replacement when code uses it. A star export, so that a stand-in that
// collides with a real export fails the type check instead of hiding it.
export * from "./removed-exports";

export { logger } from "./logger";
export {
  createRunEventFinalizer,
  finalizeRunEvents,
  type FinalizeRunOptions,
  type RunEventFinalizer,
} from "./finalize-events";
export { stripIntelligenceRoutingFields } from "./intelligence-routing-fields";

export {
  TranscriptionErrorCode,
  TranscriptionErrors,
  type TranscriptionErrorResponse,
} from "./transcription-errors";

import * as packageJson from "../package.json";
export const COPILOTKIT_VERSION = packageJson.version;

// Re-export only types from license-verifier (types are erased at compile time,
// so they don't pull in the Node-only `crypto` dependency into client bundles).
// Server-side packages (e.g. @copilotkit/runtime) should import runtime functions
// like createLicenseChecker and getLicenseWarningHeader directly from
// @copilotkit/license-verifier.
export type {
  LicenseChecker,
  LicenseStatus,
  LicensePayload,
  LicenseFeatures,
  LicenseTier,
  LicenseOwner,
} from "@copilotkit/license-verifier";

import type { LicensePayload } from "@copilotkit/license-verifier";
import type {
  RuntimeEntitlementResponse,
  RuntimeLicenseStatus,
} from "./utils/types";

// LicenseContextValue was dropped from license-verifier's public API in
// 0.3.0, so it is defined here. The context shape is owned by this package
// anyway via createLicenseContextValue below.

/**
 * License context value exposed to child components.
 * Frontend providers create their own context using this shape.
 */
export interface LicenseContextValue {
  /** Effective license status after structured entitlement precedence. Null until known. */
  status: RuntimeLicenseStatus | null;
  /** The license payload if available. Always null on the client; the payload stays server-side. */
  license: LicensePayload | null;
  /** Whether a feature is licensed. Ready entitlements override legacy status behavior. */
  checkFeature: (feature: string) => boolean;
  /** Get a numeric feature limit. Zero means unlimited; null means not applicable. */
  getLimit: (feature: string) => number | null;
}

/** Read a record value without traversing its prototype chain. */
function getOwnRecordValue<Value>(
  record: Readonly<Record<string, Value>>,
  key: string,
): Value | undefined {
  return Object.prototype.hasOwnProperty.call(record, key)
    ? record[key]
    : undefined;
}

/** Legacy UI surfaces that remain available for every active entitlement. */
function isLegacyUiFeature(feature: string): boolean {
  return feature === "chat" || feature === "popup" || feature === "sidebar";
}

/**
 * Client-safe license context factory, driven by the license authority the
 * runtime reports via /info.
 *
 * A ready managed entitlement is authoritative in both directions. A ready
 * active self-hosted entitlement is also authoritative, while an inactive
 * self-hosted response preserves the legacy signed-license fallback. Active
 * entitlements supply feature grants and limits; authoritative inactive
 * entitlements deny every feature and limit. Older runtimes that report only a
 * status retain the legacy behavior: features are enabled unless the status is
 * "expired" or "invalid", and no limits are reported. This is inlined here to
 * avoid importing the full license-verifier bundle (which depends on Node's
 * `crypto`) into browser bundles.
 */
export function createLicenseContextValue(
  status: RuntimeLicenseStatus | null | undefined,
  runtimeEntitlements?: RuntimeEntitlementResponse,
): LicenseContextValue {
  const readyEntitlement =
    runtimeEntitlements?.status === "ready"
      ? runtimeEntitlements.entitlement
      : null;
  const hasUsableSelfHostedLegacyFallback =
    readyEntitlement &&
    !readyEntitlement.active &&
    readyEntitlement.source === "selfHostedDeploymentLicense" &&
    (status === "valid" || status === "expiring");
  const featureAuthority =
    readyEntitlement && !hasUsableSelfHostedLegacyFallback
      ? readyEntitlement
      : null;
  const activeEntitlement = featureAuthority?.active ? featureAuthority : null;
  const resolvedStatus = activeEntitlement
    ? "valid"
    : readyEntitlement?.source === "managedOrgSubscription" ||
        readyEntitlement?.source === "awsMarketplaceDeploymentLicense"
      ? "none"
      : featureAuthority
        ? (status ?? "none")
        : (status ?? null);
  const featuresEnabled =
    resolvedStatus !== "expired" && resolvedStatus !== "invalid";

  return {
    status: resolvedStatus,
    license: null,
    checkFeature: (feature) =>
      featureAuthority
        ? activeEntitlement
          ? feature === "threads" &&
            Object.prototype.hasOwnProperty.call(
              activeEntitlement.limits,
              "threads.max_count",
            )
            ? true
            : (getOwnRecordValue(activeEntitlement.features, feature) ??
              isLegacyUiFeature(feature))
          : false
        : featuresEnabled,
    getLimit: (feature) =>
      activeEntitlement
        ? (getOwnRecordValue(activeEntitlement.limits, feature) ?? null)
        : null,
  };
}

export {
  A2UI_DEFAULT_GENERATION_GUIDELINES,
  A2UI_DEFAULT_DESIGN_GUIDELINES,
  ALL_GENERATIVE_UI_GUIDE_FEATURES,
  buildGenerativeUIMarkdownGuidelines,
  generativeUIGuideFeatures,
  GENERATIVE_UI_MARKDOWN_GUIDELINES,
  GENERATIVE_UI_MARKDOWN_GUIDELINES_DESCRIPTION,
  GENERATIVE_UI_MARKDOWN_SCHEMA_CONTEXT_DESCRIPTION,
} from "./a2ui-prompts";
export type { GenerativeUIGuideFeatures } from "./a2ui-prompts";
export {
  COPILOTKIT_FORWARDED_PROPS_KEY,
  COPILOTKIT_UI_ENVELOPE_FORMAT,
  envelopeToManifest,
  readCopilotKitUIEnvelope,
  readCopilotKitUIRenderer,
} from "./a2ui-envelope";
export type { CopilotKitUIEnvelope } from "./a2ui-envelope";

export type { DebugEventEnvelope } from "./debug-event-envelope";

export { GENERATE_SANDBOXED_UI_DESCRIPTION } from "./open-generative-ui-prompts";
export * from "./generative-ui/base";
// On the root, not only on `@copilotkit/shared/generative-ui`: the core
// root entry needs it, and importing the generative UI barrel there would
// load its validators and catalogs in every app (Metro does not
// tree-shake), and leave the UMD build without a global for the subpath.
export { cloneValue } from "./generative-ui/clone-value";
