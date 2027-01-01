/**
 * Evidence required for a D5/D6 pass, one feature at a time (#8788).
 *
 * A feature listed in `EVIDENCE_DEFINITIONS` earns a pass only when its
 * observation carries a complete record of the public actions, bound to the
 * cell, run and image that produced it. Every other feature keeps its existing
 * behaviour. Writers, summaries, the CLI and the dashboard all call
 * `unverifiedReason`, so they cannot disagree about what counts as a pass.
 *
 * This module is bundled into the dashboard. Keep it free of Node imports.
 */

export const FRONTEND_TOOLS_CANONICAL = {
  id: "frontend-tools-v1",
  assertionId: "frontend-tools-gradients-v1",
  requiredActionIds: ["sunset", "forest", "cosmic"],
  actions: [
    {
      id: "sunset",
      kind: "pill-dispatch",
      label: "Sunset theme",
      prompt: "Make the background a sunset gradient.",
      gradient:
        "linear-gradient(135deg, #ff7e5f 0%, #feb47b 50%, #ff6b6b 100%)",
    },
    {
      id: "forest",
      kind: "pill-dispatch",
      label: "Forest theme",
      prompt: "Switch to a deep green forest gradient.",
      gradient:
        "linear-gradient(135deg, #0a3d2e 0%, #166534 50%, #059669 100%)",
    },
    {
      id: "cosmic",
      kind: "pill-dispatch",
      label: "Cosmic theme",
      prompt: "Make it a navy → magenta cosmic gradient.",
      gradient:
        "linear-gradient(135deg, #1e3a8a 0%, #6b21a8 50%, #9333ea 100%)",
    },
  ],
} as const;

interface EvidenceDefinition {
  id: string;
  assertionId: string;
  requiredActionIds: readonly string[];
  actions: readonly { id: string; label: string; prompt: string }[];
}

/**
 * Features whose public actions and assertions are completely defined. Adding
 * an entry turns enforcement on for that feature everywhere, so add one only
 * when its shared probe exercises every action a visitor can take.
 */
export const EVIDENCE_DEFINITIONS: Readonly<
  Record<string, EvidenceDefinition>
> = {
  "frontend-tools": FRONTEND_TOOLS_CANONICAL,
};

export const EVIDENCE_FEATURE_TYPES: readonly string[] =
  Object.keys(EVIDENCE_DEFINITIONS);

/** One value that changes when either the actions or the assertions change. */
export function evidenceRevision(definition: {
  id: string;
  assertionId: string;
}): string {
  return `${definition.id}+${definition.assertionId}`;
}

/** Feature type → revision. The control plane sends this with each job. */
export const EVIDENCE_REVISIONS: Readonly<Record<string, string>> =
  Object.fromEntries(
    Object.entries(EVIDENCE_DEFINITIONS).map(([featureType, definition]) => [
      featureType,
      evidenceRevision(definition),
    ]),
  );

/** What a proof belongs to. */
export interface EvidenceBinding {
  key: string;
  observedAt: string;
  runId: string;
  deployedDigest: string;
  frontend: string;
  revision: string;
}

/**
 * Values the reader knows independently of the producer. A field that is
 * present but undefined means the reader could not establish it, which is a
 * mismatch, not a wildcard.
 */
export type EvidenceExpectation = Partial<{
  [K in "runId" | "deployedDigest" | "frontend" | "revision"]:
    | string
    | undefined;
}>;

export const UNVERIFIED_REASONS = [
  /** No action record, e.g. a skip or a producer that predates it. */
  "missing",
  /** An action record that predates run and image binding. */
  "legacy",
  /** The probe ran, but not through the public preview. */
  "diagnostic",
  /** Not every required action was dispatched, finished and asserted. */
  "partial",
  /** The actions are not from this observation. */
  "stale",
  /** The pass needed more than one attempt. */
  "retried",
  /** The record belongs to another cell, run, image, frontend or revision. */
  "mismatched",
] as const;

export type UnverifiedReason = (typeof UNVERIFIED_REASONS)[number];

/** Longest accepted gap between the last action and its observation. */
export const EVIDENCE_MAX_AGE_MS = 180_000;

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const FEATURE_KEY = /^(?:d5|d6):[^/]+\/(.+)$/;
const AGGREGATE_KEY = /^(?:d5|d6|d5-single-pill-e2e|d6-all-pills-e2e):[^/]+$/;

type Json = Record<string, unknown>;

function asObject(value: unknown): Json | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Json)
    : undefined;
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/** PocketBase returns `YYYY-MM-DD HH:MM:SS.mmmZ`; producers write ISO. */
function parseTime(value: unknown): number {
  return typeof value === "string"
    ? Date.parse(value.replace(/^(\d{4}-\d{2}-\d{2}) /, "$1T"))
    : Number.NaN;
}

function sameIds(value: unknown, expected: readonly string[]): boolean {
  return (
    Array.isArray(value) &&
    value.length === expected.length &&
    expected.every((id, index) => value[index] === id)
  );
}

/** The opted-in feature type a status key belongs to, if any. */
export function evidenceFeatureType(key: string): string | undefined {
  const featureType = FEATURE_KEY.exec(key)?.[1];
  return featureType !== undefined &&
    Object.hasOwn(EVIDENCE_DEFINITIONS, featureType)
    ? featureType
    : undefined;
}

/**
 * Check one opted-in feature's proof. `key` names the cell the reader is
 * looking at; the proof must have been recorded for exactly that cell.
 */
export function evidenceProblem(
  featureType: string,
  observation: { key: string; functional: unknown; observedAt: string },
  expected: EvidenceExpectation = {},
): UnverifiedReason | null {
  const definition = EVIDENCE_DEFINITIONS[featureType];
  if (!definition) return null;
  const proof = asObject(observation.functional);
  if (!proof) return "missing";

  // A checker that knew more than this reader (the worker knows the run and
  // image that were queued) already refused the proof. Keep its verdict.
  const refused = UNVERIFIED_REASONS.find(
    (reason) => reason === proof.unverifiedReason,
  );
  if (refused) return refused;

  const binding = asObject(proof.binding);
  if (!binding) return "legacy";
  if (proof.surface !== "preview") return "diagnostic";
  if (proof.attempts !== 1) return "retried";

  const required = definition.requiredActionIds;
  if (
    proof.disposition !== "completed" ||
    proof.firstFailure ||
    proof.incompleteReason ||
    !sameIds(proof.requiredActionIds, required) ||
    !sameIds(proof.attemptedActionIds, required) ||
    !sameIds(proof.successfulActionIds, required) ||
    !Array.isArray(proof.actions) ||
    proof.actions.length !== required.length
  )
    return "partial";

  if (
    binding.key !== observation.key ||
    binding.revision !== evidenceRevision(definition) ||
    proof.canonicalId !== definition.id ||
    proof.assertionId !== definition.assertionId ||
    binding.frontend !== (expected.frontend ?? "react") ||
    !nonEmpty(binding.runId) ||
    !DIGEST.test(String(binding.deployedDigest)) ||
    Object.entries(expected).some(([field, value]) => binding[field] !== value)
  )
    return "mismatched";

  const observedMs = parseTime(observation.observedAt);
  if (
    !Number.isFinite(observedMs) ||
    parseTime(binding.observedAt) !== observedMs
  )
    return "stale";

  const messageIds = new Set<string>();
  let previousEnd = Number.NEGATIVE_INFINITY;
  for (const [index, raw] of proof.actions.entries()) {
    const action = asObject(raw);
    const wanted = definition.actions[index]!;
    if (
      !action ||
      action.actionId !== wanted.id ||
      // Matrix artifacts omit the label and prompt text by design.
      (action.label !== undefined && action.label !== wanted.label) ||
      (action.prompt !== undefined && action.prompt !== wanted.prompt) ||
      action.dispatch !== true ||
      action.terminal !== true ||
      action.result !== true ||
      !nonEmpty(action.runId) ||
      !nonEmpty(action.threadId) ||
      !nonEmpty(action.emittedMessageId) ||
      action.terminalMessageId !== action.emittedMessageId ||
      messageIds.has(action.emittedMessageId)
    )
      return "partial";
    messageIds.add(action.emittedMessageId);
    const start = parseTime(action.startedAt);
    const end = parseTime(action.completedAt);
    if (
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      start < previousEnd ||
      end < start
    )
      return "partial";
    previousEnd = end;
  }
  if (
    previousEnd > observedMs ||
    observedMs - previousEnd > EVIDENCE_MAX_AGE_MS
  )
    return "stale";
  return null;
}

/**
 * Why a green D5/D6 observation is not a pass, or `null` when it is one (or
 * when the key is not subject to evidence). Failures always return `null`: a
 * red needs no proof.
 *
 * A service aggregate is unverified when its producer lists unverified
 * features, so a run cannot report a clean service around them.
 */
export function unverifiedReason(
  observation: {
    key: string;
    state: string;
    signal?: unknown;
    observedAt: string;
  },
  expected?: EvidenceExpectation,
): UnverifiedReason | null {
  if (observation.state !== "green") return null;
  const signal = asObject(observation.signal);
  const featureType = evidenceFeatureType(observation.key);
  if (featureType !== undefined)
    return evidenceProblem(
      featureType,
      {
        key: observation.key,
        functional: signal?.functional,
        observedAt: observation.observedAt,
      },
      expected,
    );
  return AGGREGATE_KEY.test(observation.key) &&
    Array.isArray(signal?.unverified) &&
    signal.unverified.length > 0
    ? "partial"
    : null;
}
