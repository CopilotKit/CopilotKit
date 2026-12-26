import packageInfo from "../../../../package.json";
import { afterEach, expect, test, vi } from "vitest";
import { nextTick, reactive } from "vue";
import { mount } from "@vue/test-utils";
import { configureWebInspectorElement } from "@copilotkit/web-inspector";
import CopilotKitInspector from "../CopilotKitInspector.vue";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

test.each(["development", "production"])(
  "passes its package version and %s mode to notification targeting",
  async (environment) => {
    vi.stubEnv("NODE_ENV", environment);
    const wrapper = mount(CopilotKitInspector);
    try {
      await nextTick();
      await vi.dynamicImportSettled();
      await nextTick();
      expect(configureWebInspectorElement).toHaveBeenCalledWith(
        expect.any(HTMLElement),
        null,
        {
          development: environment === "development",
          framework: "vue",
          sdkVersion: packageInfo.version,
        },
      );
    } finally {
      wrapper.unmount();
    }
  },
);

test("forwards defaultAnchor to configureWebInspectorElement and updates it dynamically", async () => {
  vi.stubEnv("NODE_ENV", "development");
  const initialAnchor = {
    horizontal: "left" as const,
    vertical: "bottom" as const,
  };
  const nextAnchor = {
    horizontal: "right" as const,
    vertical: "bottom" as const,
  };
  const wrapper = mount(CopilotKitInspector, {
    props: { defaultAnchor: initialAnchor },
  });
  try {
    await nextTick();
    await vi.dynamicImportSettled();
    await nextTick();
    expect(configureWebInspectorElement).toHaveBeenCalledWith(
      expect.any(HTMLElement),
      null,
      {
        development: true,
        framework: "vue",
        sdkVersion: packageInfo.version,
      },
      { defaultAnchor: initialAnchor },
    );
    const inspector = wrapper.element as HTMLElement & {
      defaultAnchor?: unknown;
    };
    await wrapper.setProps({ defaultAnchor: nextAnchor });
    await nextTick();
    expect(inspector.defaultAnchor).toEqual(nextAnchor);
  } finally {
    wrapper.unmount();
  }
});

test("reacts to in-place anchor field mutations and clears to undefined", async () => {
  vi.stubEnv("NODE_ENV", "development");
  const anchor = reactive({
    horizontal: "left" as "left" | "right",
    vertical: "bottom" as "top" | "bottom",
  });
  const wrapper = mount(CopilotKitInspector, {
    props: { defaultAnchor: anchor },
  });
  try {
    await nextTick();
    await vi.dynamicImportSettled();
    await nextTick();
    const inspector = wrapper.element as HTMLElement & {
      defaultAnchor?: unknown;
    };
    const previousRef = inspector.defaultAnchor;

    anchor.horizontal = "right";
    await nextTick();
    expect(inspector.defaultAnchor).toEqual({
      horizontal: "right",
      vertical: "bottom",
    });
    expect(inspector.defaultAnchor).not.toBe(previousRef);

    await wrapper.setProps({ defaultAnchor: undefined });
    await nextTick();
    expect(inspector.defaultAnchor).toBeUndefined();
  } finally {
    wrapper.unmount();
  }
});
