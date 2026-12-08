import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as VuePackage from "../index";
import * as GenerativeUIEntry from "../generative-ui";
import * as GenerativeUIChartEntry from "../generative-ui-chart";
import * as GenerativeUIMapEntry from "../generative-ui-map";

describe("package exports", () => {
  it("exports chat components and built-in activity renderers from the package root", () => {
    expect(typeof VuePackage.CopilotChat).toBe("object");
    expect(typeof VuePackage.CopilotChat.View).toBe("object");
    expect(typeof VuePackage.CopilotChatMessageView).toBe("object");
    expect(typeof VuePackage.CopilotChatToolCallsView).toBe("object");
    expect(typeof VuePackage.CopilotChatToolCallGroup).toBe("object");
    expect(typeof VuePackage.CopilotChatInput).toBe("object");
    expect(typeof VuePackage.CopilotChatAssistantMessage).toBe("object");
    expect(typeof VuePackage.CopilotChatUserMessage).toBe("object");
    expect(typeof VuePackage.CopilotChatReasoningMessage).toBe("object");
    expect(typeof VuePackage.CopilotChatSuggestionPill).toBe("object");
    expect(typeof VuePackage.CopilotChatSuggestionView).toBe("object");
    expect(typeof VuePackage.CopilotChatView).toBe("object");
    expect(typeof VuePackage.CopilotPopupView).toBe("object");
    expect(typeof VuePackage.CopilotPopupView.WelcomeScreen).toBe("object");
    expect(typeof VuePackage.CopilotPopup).toBe("object");
    expect(typeof VuePackage.CopilotSidebar).toBe("object");
    expect(VuePackage.MCPAppsActivityType).toBe("mcp-apps");
    expect(typeof VuePackage.MCPAppsActivityRenderer).toBe("object");
    // Standard Schemas since 2.0 (see the generative UI migration guide).
    expect(VuePackage.OpenGenerativeUIContentSchema["~standard"].vendor).toBe(
      "copilotkit",
    );
    expect(VuePackage.GenerateSandboxedUiArgsSchema["~standard"].vendor).toBe(
      "copilotkit",
    );
  });

  it("no longer exports the A2UI v0.9 renderer, since 2.0", () => {
    // Generative UI (`/generative-ui`) is the only A2UI path now. The removed
    // functions and components, and the v1 hooks, are stand-ins that throw
    // (removed-exports.test.ts). A removed constant has no stand-in.
    for (const name of [
      "A2UISurfaceActivityType",
      "A2UIActivityContentSchema",
      "vueBasicCatalog",
      "A2uiSurface",
      "createVueComponent",
    ]) {
      expect(VuePackage).not.toHaveProperty(name);
    }
  });

  it("exports CopilotKit as an alias of CopilotKitProvider", () => {
    expect(VuePackage.CopilotKit).toBe(VuePackage.CopilotKitProvider);
  });

  it("exports CopilotKitStyles and no stylesheet, since the CSS is injected", () => {
    const packageJson: { exports?: Record<string, unknown> } = JSON.parse(
      readFileSync("package.json", "utf8"),
    );

    expect(typeof VuePackage.CopilotKitStyles).toBe("object");
    expect(packageJson.exports?.["./styles.css"]).toBeUndefined();
  });
});

describe("generative UI entry exports", () => {
  it("exports the React /generative-ui runtime names from /generative-ui", () => {
    expect(Object.keys(GenerativeUIEntry).sort()).toEqual([
      "A2UI_FORMAT_ID",
      "DefaultGenerativeUIChatCard",
      "GenerativeUIError",
      "GenerativeUISurface",
      "JSON_RENDER_FORMAT_ID",
      "MarkdownSurfaces",
      "OPENUI_LANG_FORMAT_ID",
      "a2ui",
      "child",
      "childList",
      "createGenerativeUI",
      "exportA2UICatalog",
      "jsonRender",
      "openuiLang",
      "standardUI",
      "useGenerativeUIAccessibility",
      "useGenerativeUIFunction",
      "useGenerativeUIRuntime",
      "useGenerativeUIState",
    ]);
  });

  it("exports the chart plugin and its provide function from /generative-ui/chart", () => {
    expect(Object.keys(GenerativeUIChartEntry).sort()).toEqual([
      "GenerativeUIChart",
      "provideGenerativeUIChart",
    ]);
  });

  it("exports the map plugin from /generative-ui/map", () => {
    expect(Object.keys(GenerativeUIMapEntry)).toEqual(["GenerativeUIMap"]);
  });
});
