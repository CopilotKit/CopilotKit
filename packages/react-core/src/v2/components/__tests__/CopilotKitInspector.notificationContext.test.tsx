import { act, cleanup, render } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { configureWebInspectorElement } from "@copilotkit/web-inspector";
import packageInfo from "../../../../package.json";
import { CopilotKitInspector } from "../CopilotKitInspector";
vi.mock("@copilotkit/web-inspector", () => ({
  WEB_INSPECTOR_TAG: "cpk-notification-test",
  defineWebInspector: vi.fn(),
  configureWebInspectorElement: vi.fn((element) => element),
}));
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});
test.each(["development", "production"])(
  "passes its package version and %s mode to notification targeting",
  async (environment) => {
    vi.stubEnv("NODE_ENV", environment);
    render(<CopilotKitInspector />);
    await act(async () => {
      await vi.dynamicImportSettled();
    });
    expect(configureWebInspectorElement).toHaveBeenCalledWith(
      expect.any(HTMLElement),
      null,
      {
        development: environment === "development",
        framework: "react",
        sdkVersion: packageInfo.version,
      },
    );
  },
);

test("forwards defaultAnchor to configureWebInspectorElement and updates it dynamically", async () => {
  vi.stubEnv("NODE_ENV", "development");
  const initialAnchor = {
    horizontal: "left" as const,
    vertical: "bottom" as const,
  };
  const nextAnchor = { horizontal: "left" as const, vertical: "top" as const };
  const { rerender, container } = render(
    <CopilotKitInspector defaultAnchor={initialAnchor} />,
  );
  await act(async () => {
    await vi.dynamicImportSettled();
  });
  expect(configureWebInspectorElement).toHaveBeenCalledWith(
    expect.any(HTMLElement),
    null,
    {
      development: true,
      framework: "react",
      sdkVersion: packageInfo.version,
    },
    { defaultAnchor: initialAnchor },
  );
  const inspector = container.querySelector("cpk-notification-test") as
    | (HTMLElement & { defaultAnchor?: unknown })
    | null;
  expect(inspector).not.toBeNull();
  rerender(<CopilotKitInspector defaultAnchor={nextAnchor} />);
  await act(async () => {});
  expect(inspector?.defaultAnchor).toEqual(nextAnchor);
});
