import { z } from "zod";

/** The profile `npm run agent:apply` creates from omnara/agent.yaml. */
export const DEFAULT_PROFILE = "copilotkit-assistant";
/** Hosted Omnara. A self-hosted deployment serves its API at /api/v1. */
export const DEFAULT_API_URL = "https://api.omnara.com/v1";

export class OmnaraConfigurationError extends Error {
  constructor(keys: string[]) {
    super(
      `Omnara setup is incomplete. Check ${keys.join(", ")} in the server environment (.env.local for Next.js; showcase/.env for Docker Compose). See README.md for profile setup.`,
    );
    this.name = "OmnaraConfigurationError";
  }
}

/** Read the server-side Omnara settings, or explain what setup is missing. */
export function omnaraConfig(
  env: Readonly<Record<string, string | undefined>>,
) {
  const config = z
    .object({
      OMNARA_API_KEY: z.string().min(1),
      OMNARA_ORG_ID: z.string().startsWith("org_"),
      OMNARA_PROJECT_ID: z.string().startsWith("proj_"),
      OMNARA_PROFILE: z.string().min(1).default(DEFAULT_PROFILE),
      OMNARA_API_URL: z.string().url().default(DEFAULT_API_URL),
    })
    .safeParse({
      ...env,
      OMNARA_PROFILE: env.OMNARA_PROFILE || undefined,
      OMNARA_API_URL: env.OMNARA_API_URL || undefined,
    });
  if (!config.success) {
    const keys = [...new Set(config.error.issues.map((i) => i.path[0]))];
    throw new OmnaraConfigurationError(keys.map(String));
  }
  const data = config.data;
  return {
    apiKey: data.OMNARA_API_KEY,
    orgId: data.OMNARA_ORG_ID,
    projectId: data.OMNARA_PROJECT_ID,
    profile: data.OMNARA_PROFILE,
    baseUrl: data.OMNARA_API_URL,
  };
}

export function omnaraFixtureConfig(
  env: Readonly<Record<string, string | undefined>>,
) {
  const profile = env.OMNARA_FIXTURE_PROFILE?.trim();
  const key = env.SHOWCASE_FIXTURE_SESSION_KEY;
  if (env.OMNARA_FIXTURE_PROFILE === undefined && key === undefined) return;

  const defaultProfile = env.OMNARA_PROFILE?.trim();
  if (!defaultProfile || !profile || defaultProfile === profile) {
    throw new OmnaraConfigurationError([
      "OMNARA_PROFILE",
      "OMNARA_FIXTURE_PROFILE",
    ]);
  }
  if (!key || !/^[a-f0-9]{64}$/.test(key)) {
    throw new OmnaraConfigurationError(["SHOWCASE_FIXTURE_SESSION_KEY"]);
  }
  return { profile, key };
}
