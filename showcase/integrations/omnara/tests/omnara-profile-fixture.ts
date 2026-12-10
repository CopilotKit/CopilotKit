export const idSuffix = "a".repeat(26);
export const orgId = `org_${idSuffix}`;
export const projectId = `proj_${idSuffix}`;
export const configId = `acfg_${idSuffix}`;
export const profileId = `aprf_${idSuffix}`;
export const profilePath = `/v1/orgs/${orgId}/projects/${projectId}/agent-profiles`;
export const aimockModel = {
  provider_config: "copilotkit-aimock",
  name: "aimock",
};
const timestamp = "2026-12-03T00:00:00Z";

export function profileSummary(
  name: string,
  model: typeof aimockModel,
  id = profileId,
) {
  return {
    id,
    org_id: orgId,
    project_id: projectId,
    name,
    current_config_id: configId,
    current_generation: 1,
    created_at: timestamp,
    updated_at: timestamp,
    current_config: {
      id: configId,
      org_id: orgId,
      project_id: projectId,
      effective_definition_hash: "test-hash",
      created_at: timestamp,
      model: {
        ...model,
        provider_model_slug: model.name,
        configured_model_id: `mdl_${idSuffix}`,
        current_revision_id: `mrev_${idSuffix}`,
        api_format: "openai-chat-completions",
        api_variant: "default",
        context_window_tokens: 1024,
        max_output_tokens: null,
        default_cache_retention: "none",
        supports_tools: true,
        supports_reasoning: false,
        default_reasoning_effort: "none",
        supported_reasoning_efforts: [],
        input_modalities: ["text"],
        output_modalities: ["text"],
      },
    },
  };
}
