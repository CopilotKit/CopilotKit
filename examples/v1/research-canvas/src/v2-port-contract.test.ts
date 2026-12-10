import { readFileSync } from "node:fs";
import { expect, test } from "vitest";

const readSource = (relativePath: string) =>
  readFileSync(new URL(relativePath, import.meta.url), "utf8");

test("loads the LangGraph deployment URL only from server configuration", () => {
  const route = readSource("./app/api/copilotkit/[[...slug]]/route.ts");
  const page = readSource("./app/page.tsx");
  const modelSelectorProvider = readSource("./lib/model-selector-provider.tsx");

  expect(route).toContain(
    "const deploymentUrl = process.env.LGC_DEPLOYMENT_URL;",
  );
  expect(route).not.toContain("x-lgc-deployment-url");
  expect(page).not.toContain("x-lgc-deployment-url");
  expect(modelSelectorProvider).not.toContain("lgcDeploymentUrl");
});

test("routes every supported model through the bundled research agent", () => {
  const modelSelector = readSource("./components/ModelSelector.tsx");
  const modelSelectorProvider = readSource("./lib/model-selector-provider.tsx");
  const route = readSource("./app/api/copilotkit/[[...slug]]/route.ts");

  expect(modelSelector).not.toContain("crewai");
  expect(modelSelector).toContain('google_genai: "Google Gemini"');
  // The picker lists only the providers the deployment enabled.
  expect(modelSelector).toContain("const models = enabledModels();");
  expect(modelSelectorProvider).not.toContain("research_agent_crewai");
  expect(modelSelectorProvider).toContain('const agent = "research_agent";');
  expect(modelSelectorProvider).not.toContain("research_agent_google_genai");
  expect(route).not.toContain("research_agent_google_genai");
});

test("leaves the chat's colors to the shared theme", () => {
  const globalStyles = readSource("./app/globals.css");
  const main = readSource("./app/Main.tsx");

  // --primary is an HSL triplet for the shadcn controls, so a bare
  // var(--primary) is not a color.
  expect(globalStyles).not.toContain("color: var(--primary);");
  // No v1 chat-class overrides or inline palette fighting the theme.
  expect(globalStyles).not.toMatch(/\.copilotKit(Chat|Input|Message)\b/);
  expect(main).not.toContain('"--primary"');

  // The negative checks above pass for a missing theme too, so also check
  // that the shared theme is in place and the chat sits inside it.
  const themeStart = globalStyles.indexOf("/* ---- CopilotKit demo theme");
  expect(themeStart).toBeGreaterThanOrEqual(0);
  const theme = globalStyles.slice(themeStart);
  expect(theme).toMatch(/--ck-text-primary:\s*#141021;/);
  expect(theme).toMatch(/\[data-copilotkit\]\s*\{[^}]*--cpk-font-sans:/);
  expect(theme).toMatch(
    /\.ck-chat-embedded \[data-copilotkit\]\s*\{[^}]*background-color: transparent/,
  );
  expect(main).toMatch(
    /className="[^"]*\bck-chat-embedded\b[^"]*"[\s\S]*?<CopilotChat\b/,
  );
});

test("replaces the delete question with a neutral completed status", () => {
  const researchCanvas = readSource("./components/ResearchCanvas.tsx");

  expect(researchCanvas).toContain('if (status === "complete")');
  expect(researchCanvas).toContain('role="status"');
  expect(researchCanvas).toContain("Response recorded.");
});

test("keeps research edits disabled until the agent is ready", () => {
  const researchCanvas = readSource("./components/ResearchCanvas.tsx");

  expect(researchCanvas).toContain("agent: researchAgent, isReady");
  expect(researchCanvas).toContain("disabled={!isReady}");
  expect(researchCanvas).toContain("aria-busy={!isReady}");
  expect(researchCanvas).toContain("if (!isReady) {");
  expect(researchCanvas).toContain(
    "handleCardClick={isReady ? handleCardClick : undefined}",
  );
  expect(researchCanvas).toContain(
    "removeResource={isReady ? removeResource : undefined}",
  );
});

test("leaves run errors to the in-chat notice, not a CopilotKit toast", () => {
  const page = readSource("./app/page.tsx");
  const main = readSource("./app/Main.tsx");

  expect(page).toContain("showDevConsole={false}");
  expect(main).toContain("<RunErrorProvider");
});
