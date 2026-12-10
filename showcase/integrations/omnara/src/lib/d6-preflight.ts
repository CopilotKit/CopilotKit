import { bearerToken, createOmnaraClient, sdk } from "@omnara/sdk";
import { omnaraConfig } from "./omnara-config";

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
  env: Readonly<Record<string, string | undefined>>,
  fixtureProfile?: string,
): Promise<string | undefined> {
  const profile = fixtureProfile ?? env.OMNARA_PROFILE?.trim();
  if (!profile) {
    return "Omnara D6 preflight requires OMNARA_PROFILE to name an isolated AIMock profile.";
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
      return "Omnara D6 preflight could not resolve the selected profile's current configuration.";
    }
    const model = selected.current_config.model;
    if (
      model.provider_config !== "copilotkit-aimock" ||
      model.name !== "aimock"
    ) {
      return "Omnara D6 preflight requires the selected profile to use copilotkit-aimock / aimock.";
    }
  } catch {
    return "Omnara D6 preflight could not read the selected profile from the configured project.";
  }
}
