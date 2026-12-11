import { ApiError, bearerToken, createOmnaraClient, sdk } from "@omnara/sdk";
import { omnaraConfig } from "./omnara-config";

type OmnaraEnv = Readonly<Record<string, string | undefined>>;
type ProfileFailure = { message: string; retryable?: boolean };

const PROFILE_CACHE_MS = 60_000;
const PROFILE_RETRY_MS = 10_000;
const PROFILE_MAX_STALE_MS = 5 * 60_000;

// The shared D6 driver sends this test ID on its browser requests.
export function isOmnaraD6Run(request: Request): boolean {
  return request.headers.get("X-Test-Id")?.startsWith("d6-omnara-") ?? false;
}

// D5 shares the D6 browser driver and test ID.
export function isOmnaraFixtureProbe(request: Request): boolean {
  const testId = request.headers.get("X-Test-Id") ?? "";
  return testId.startsWith("d4-omnara-") || isOmnaraD6Run(request);
}

export async function omnaraD6ProfileError(
  env: OmnaraEnv,
  fixtureProfile?: string,
): Promise<string | undefined> {
  return (await checkFixtureProfile(env, fixtureProfile))?.message;
}

// Cache only the demo's display mode. D6 checks the hosted profile on every run.
export function createOmnaraFixturePreview(env: OmnaraEnv) {
  let nextCheckAt = 0;
  let fixtureUntil = 0;
  let inFlight: Promise<void> | undefined;

  return async function isFixturePreviewEnabled() {
    if (Date.now() >= nextCheckAt) {
      inFlight ??= checkFixtureProfile(env)
        .then((failure) => {
          const now = Date.now();
          if (failure?.retryable) {
            nextCheckAt = now + PROFILE_RETRY_MS;
            return;
          }
          fixtureUntil = failure ? 0 : now + PROFILE_MAX_STALE_MS;
          nextCheckAt = now + PROFILE_CACHE_MS;
        })
        .finally(() => {
          inFlight = undefined;
        });
      await inFlight;
    }
    return Date.now() < fixtureUntil;
  };
}

async function checkFixtureProfile(
  env: OmnaraEnv,
  fixtureProfile?: string,
): Promise<ProfileFailure | undefined> {
  const profile = fixtureProfile ?? env.OMNARA_PROFILE;
  if (!profile?.trim()) {
    return {
      message:
        "Omnara D6 preflight requires OMNARA_PROFILE to name an isolated AIMock profile.",
    };
  }

  try {
    const { apiKey, baseUrl, orgId, projectId } = omnaraConfig(env);
    const client = createOmnaraClient({ baseUrl, auth: bearerToken(apiKey) });
    const path = { orgID: orgId, projectID: projectId };
    const signal = AbortSignal.timeout(5_000);
    // Match the adapter's profile resolution by ID or by exact name.
    const selected = profile.startsWith("aprf_")
      ? (
          await sdk.getAgentProfile({
            client,
            path: { ...path, agentProfileID: profile },
            signal,
          })
        ).data
      : (
          await sdk.listAgentProfiles({
            client,
            path,
            query: { name: profile.replace(/[\\*?]/g, "\\$&"), limit: 100 },
            signal,
          })
        ).data?.data.find((entry) => entry.name === profile);
    if (
      !selected ||
      selected.current_config.id !== selected.current_config_id
    ) {
      return {
        message:
          "Omnara D6 preflight could not resolve the selected profile's current configuration.",
      };
    }
    const model = selected.current_config.model;
    if (
      model.provider_config !== "copilotkit-aimock" ||
      model.name !== "aimock"
    ) {
      return {
        message:
          "Omnara D6 preflight requires the selected profile to use copilotkit-aimock / aimock.",
      };
    }
  } catch (error) {
    const status = error instanceof ApiError ? error.status : undefined;
    return {
      message:
        "Omnara D6 preflight could not read the selected profile from the configured project.",
      retryable:
        status === undefined ||
        status === 408 ||
        status === 429 ||
        status >= 500,
    };
  }
}
