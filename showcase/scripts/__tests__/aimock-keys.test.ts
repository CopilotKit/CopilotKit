import { expect, test } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

// showcase/aimock/keys.json is the source for AIMOCK_KEYS_JSON on the deployed
// aimock. These checks keep it complete and free of secrets.

const SHOWCASE = path.resolve(__dirname, "..", "..");
const readJson = (file: string) =>
  JSON.parse(readFileSync(path.join(SHOWCASE, file), "utf8"));

interface NamedKey {
  id: string;
  secretEnv: string;
  upstream?: boolean;
  providers?: string[];
  models?: string[];
  rpm?: number;
  concurrency?: number;
}

const keys: NamedKey[] = readJson("aimock/keys.json");
const services: { name: string; runtimeDeps?: string[] }[] = readJson(
  "scripts/railway-envs.generated.json",
).services;

const FIXTURES_ONLY = ["harness", "harness-workers", "omnara"];
const FAMILY: Record<string, string> = {
  openai: "gpt",
  anthropic: "claude",
  gemini: "gemini",
};

test("every aimock caller has exactly one named key", () => {
  const demos = services
    .filter((service) => service.runtimeDeps?.includes("aimock"))
    .map((service) => service.name);
  // The harness reads the aimock journal, and omnara is an external caller.
  // The docs help chat in shell calls aimock directly. None of them is wired
  // to aimock as a runtime dependency.
  expect(keys.map((key) => key.id).sort()).toEqual(
    [...demos, "shell", ...FIXTURES_ONLY].sort(),
  );
});

test("keys name their own secret variable and never hold a secret", () => {
  for (const key of keys) {
    expect(key).not.toHaveProperty("secret");
    expect(key.secretEnv).toBe(
      `AIMOCK_KEY_${key.id.toUpperCase().replaceAll("-", "_")}`,
    );
  }
});

test("a key is fixtures-only or has a complete upstream policy", () => {
  for (const { id, secretEnv: _, ...policy } of keys) {
    if (FIXTURES_ONLY.includes(id)) {
      expect(policy, id).toEqual({ upstream: false });
      continue;
    }
    // The Google project behind the Gemini key is capped at 5 requests a minute.
    const gemini = policy.providers?.[0] === "gemini";
    expect(policy, id).toEqual({
      providers: [expect.stringMatching(/^(openai|anthropic|gemini)$/)],
      models: gemini ? ["gemini-3.1-flash-lite"] : expect.any(Array),
      rpm: gemini ? 5 : 30,
      concurrency: 6,
    });
    expect(policy.models, id).not.toHaveLength(0);
    // Exact names from the key's own provider: a prefix would admit costlier
    // siblings, and another provider's model could never be served.
    const family = FAMILY[policy.providers![0]];
    for (const model of policy.models!) {
      expect(model, id).toMatch(new RegExp(`^${family}-[a-z0-9.-]+$`));
    }
  }
});
