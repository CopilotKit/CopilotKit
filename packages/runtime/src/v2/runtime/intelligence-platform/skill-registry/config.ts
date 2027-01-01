import { CopilotKitIntelligence } from "../client";
import type { LearnedSkillsSource } from "../learned-skills";
import { SkillDeliveryError } from "./errors";

export interface SkillRegistryCommonOptions {
  freshnessWindowMs?: number;
  requestTimeoutMs?: number;
  debug?: boolean;
}
/** One published container and an optional exact revision pin. */
export interface SkillRegistryContainer {
  readonly id: string;
  readonly revision?: string;
}

interface MultipleContainerSelection {
  containers: readonly SkillRegistryContainer[];
  containerId?: never;
  revision?: never;
}

/** Load snapshots from Intelligence. This is the default. */
interface IntelligenceConnectionOptions {
  client?: CopilotKitIntelligence;
  apiKey?: string;
  apiUrl?: string;
  source?: never;
}

/** Load snapshots from a custom store. Intelligence environment is not read. */
interface CustomSourceOptions {
  source: LearnedSkillsSource;
  client?: never;
  apiKey?: never;
  apiUrl?: never;
}

/**
 * Legacy selection and explicit multi-container selection cannot be combined.
 * Neither can a custom source and an Intelligence connection. A custom source
 * has no environment defaults, so it needs an explicit container.
 */
export type SkillRegistryOptions = SkillRegistryCommonOptions &
  (
    | (IntelligenceConnectionOptions &
        (
          | { containerId?: string; revision?: string; containers?: never }
          | MultipleContainerSelection
        ))
    | (CustomSourceOptions &
        (
          | { containerId: string; revision?: string; containers?: never }
          | MultipleContainerSelection
        ))
  );

/** Exactly one of an Intelligence client or a custom source. */
type RegistryConnection =
  | { readonly client: CopilotKitIntelligence; readonly source?: never }
  | { readonly source: LearnedSkillsSource; readonly client?: never };

interface RegistryCommonConfig {
  readonly freshnessWindowMs: number;
  readonly requestTimeoutMs: number;
  readonly debug: boolean;
}

export type SingleContainerConfig = RegistryCommonConfig & {
  readonly containerId: string;
  readonly revision?: string;
  readonly containers?: never;
};

export type RegistryConfig = RegistryConnection &
  (
    | SingleContainerConfig
    | (RegistryCommonConfig & {
        readonly containers: readonly SkillRegistryContainer[];
        readonly containerId?: never;
        readonly revision?: never;
      })
  );

/** Resolve once. Never retain the options object, environment, or a second key. */
export function resolveRegistryConfig(
  options: SkillRegistryOptions = {},
  environment: NodeJS.ProcessEnv = process.env,
): RegistryConfig {
  try {
    const customSource = options.source;
    const multiple = options.containers !== undefined;
    if (
      multiple &&
      (options.containerId !== undefined || options.revision !== undefined)
    ) {
      throw new SkillDeliveryError("INVALID_CONFIG", false);
    }
    // Environment defaults name an Intelligence container and revision. They
    // must not select anything in a custom store.
    const defaults = multiple || customSource !== undefined ? {} : environment;
    const containerId =
      options.containerId ?? defaults.CPK_INTELLIGENCE_LEARNING_CONTAINER_ID;
    const revision =
      options.revision ?? defaults.CPK_INTELLIGENCE_SKILLS_REVISION;
    let containers: readonly SkillRegistryContainer[] | undefined;
    if (multiple) {
      if (
        !Array.isArray(options.containers) ||
        options.containers.length === 0 ||
        options.containers.length > 50
      ) {
        throw new SkillDeliveryError("INVALID_CONFIG", false);
      }
      const seen = new Set<string>();
      containers = Object.freeze(
        options.containers.map((source) => {
          if (
            !source ||
            typeof source.id !== "string" ||
            !source.id.trim() ||
            // Reject control characters in caller-provided container IDs.
            // eslint-disable-next-line no-control-regex
            /[\u0000-\u001f\u007f]/.test(source.id) ||
            seen.has(source.id) ||
            (source.revision !== undefined &&
              (typeof source.revision !== "string" || !source.revision.trim()))
          ) {
            throw new SkillDeliveryError("INVALID_CONFIG", false);
          }
          // Reject malformed Unicode before constructing a qualified tool name.
          encodeURIComponent(source.id);
          seen.add(source.id);
          return Object.freeze({
            id: source.id,
            ...(source.revision !== undefined
              ? { revision: source.revision }
              : {}),
          });
        }),
      );
    }
    const freshnessWindowMs = options.freshnessWindowMs ?? 5_000;
    const requestTimeoutMs = options.requestTimeoutMs ?? 5_000;
    const debug = options.debug ?? false;
    if (
      (!multiple && (typeof containerId !== "string" || !containerId.trim())) ||
      (revision !== undefined &&
        (typeof revision !== "string" || revision.length === 0)) ||
      !Number.isSafeInteger(freshnessWindowMs) ||
      freshnessWindowMs < 0 ||
      !Number.isSafeInteger(requestTimeoutMs) ||
      requestTimeoutMs < 1 ||
      requestTimeoutMs > 2_147_483_647 ||
      typeof debug !== "boolean"
    )
      throw new SkillDeliveryError("INVALID_CONFIG", false);
    let client = options.client;
    if (customSource !== undefined) {
      if (
        !customSource ||
        typeof customSource.getSnapshot !== "function" ||
        client !== undefined ||
        options.apiKey !== undefined ||
        options.apiUrl !== undefined
      )
        throw new SkillDeliveryError("INVALID_CONFIG", false);
    } else if (client !== undefined) {
      if (
        !client ||
        typeof (multiple
          ? client.getLearnedSkillsSnapshots
          : client.getLearnedSkillsSnapshot) !== "function"
      )
        throw new SkillDeliveryError("INVALID_CONFIG", false);
    } else {
      const apiKey = options.apiKey ?? environment.CPK_INTELLIGENCE_API_KEY;
      const apiUrl = options.apiUrl ?? environment.INTELLIGENCE_API_URL;
      if (typeof apiKey !== "string" || !apiKey.trim())
        throw new SkillDeliveryError("INVALID_CONFIG", false);
      if (apiUrl?.trim()) {
        const url = new URL(apiUrl);
        if (
          !["http:", "https:"].includes(url.protocol) ||
          url.username ||
          url.password ||
          url.search ||
          url.hash
        )
          throw new SkillDeliveryError("INVALID_CONFIG", false);
      }
      client = new CopilotKitIntelligence({
        apiKey,
        ...(apiUrl !== undefined ? { apiUrl } : {}),
        // This private helper client uses REST only. Explicitly retain the
        // canonical websocket default to prevent an irrelevant host warning.
        ...(apiUrl?.trim()
          ? { wsUrl: "wss://realtime.intelligence.copilotkit.ai" }
          : {}),
      });
    }
    return Object.freeze({
      ...(customSource ? { source: customSource } : { client: client! }),
      ...(containers
        ? { containers }
        : {
            containerId: containerId!,
            ...(revision !== undefined ? { revision } : {}),
          }),
      freshnessWindowMs,
      requestTimeoutMs,
      debug,
    });
  } catch (error) {
    if (error instanceof SkillDeliveryError) throw error;
    throw new SkillDeliveryError("INVALID_CONFIG", false, error);
  }
}
