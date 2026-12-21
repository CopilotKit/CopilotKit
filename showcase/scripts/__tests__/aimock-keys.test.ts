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
const services: string[] = readJson(
  "scripts/railway-envs.generated.json",
).services.map((service: { name: string }) => service.name);

// Services that make no aimock call of their own.
const NOT_A_CALLER = /^showcase-(omnara|intelligence-.+)$/;

const FIXTURES_ONLY = ["harness", "harness-workers", "omnara"];

test("every aimock caller has exactly one named key", () => {
  const callers = services.filter(
    (name) =>
      /^(showcase-|starter-|harness|shell$)/.test(name) &&
      !NOT_A_CALLER.test(name),
  );
  // omnara is an external caller, not a Railway service that calls aimock.
  expect(keys.map((key) => key.id).sort()).toEqual(
    [...callers, "omnara"].sort(),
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
    // Exact names only: a prefix would admit costlier siblings.
    for (const model of policy.models!) {
      expect(model, id).toMatch(/^(gpt|claude|gemini)-[a-z0-9.-]+$/);
    }
  }
});
