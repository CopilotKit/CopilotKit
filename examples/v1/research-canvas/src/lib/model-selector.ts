const supportedModels = ["openai", "anthropic", "google_genai"] as const;

export type SupportedModel = (typeof supportedModels)[number];

function isSupportedModel(model: string): model is SupportedModel {
  return supportedModels.some((supportedModel) => supportedModel === model);
}

/**
 * The model providers this deployment can run, from
 * NEXT_PUBLIC_RESEARCH_MODELS (comma-separated, for example
 * "openai,anthropic"). The provider keys live on the agent server, which the
 * page cannot see, so whoever deploys the demo lists the providers they gave
 * keys to. Defaults to OpenAI alone.
 */
export function enabledModels(
  setting: string | undefined = process.env.NEXT_PUBLIC_RESEARCH_MODELS,
): SupportedModel[] {
  const listed = (setting ?? "")
    .split(",")
    .map((model) => model.trim())
    .filter(isSupportedModel);
  const unique = [...new Set(listed)];
  return unique.length > 0 ? unique : ["openai"];
}

/** Returns an enabled model name for the model selector query parameter. */
export function normalizeModel(
  model: string | null | undefined,
  enabled: readonly SupportedModel[] = enabledModels(),
): SupportedModel {
  return enabled.find((enabledModel) => enabledModel === model) ?? enabled[0];
}
