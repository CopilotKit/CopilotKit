import { bearerToken, createOmnaraClient, sdk } from "@omnara/sdk";
import { omnaraConfig } from "./omnara-config";

const REQUEST_TIMEOUT_MS = 5_000;

export type OmnaraApi = ReturnType<typeof omnaraApi>;

/** Client and project path for direct Omnara API calls. */
export function omnaraApi(env: Readonly<Record<string, string | undefined>>) {
  const { apiKey, baseUrl, orgId, projectId } = omnaraConfig(env);
  return {
    client: createOmnaraClient({ baseUrl, auth: bearerToken(apiKey) }),
    path: { orgID: orgId, projectID: projectId },
  };
}

/** Match the adapter's profile resolution by ID or by exact name. */
export async function findAgentProfile(
  { client, path }: OmnaraApi,
  profile: string,
) {
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  if (profile.startsWith("aprf_")) {
    return (
      await sdk.getAgentProfile({
        client,
        path: { ...path, agentProfileID: profile },
        signal,
      })
    ).data;
  }
  return (
    await sdk.listAgentProfiles({
      client,
      path,
      query: { name: profile.replace(/[\\*?]/g, "\\$&"), limit: 100 },
      signal,
    })
  ).data?.data.find((entry) => entry.name === profile);
}
