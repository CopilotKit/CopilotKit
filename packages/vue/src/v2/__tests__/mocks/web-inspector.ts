import { vi } from "vitest";

export const WEB_INSPECTOR_TAG = "cpk-web-inspector";

export class WebInspectorElement extends HTMLElement {
  autoAttachCore = true;
  core: unknown = null;
  defaultAnchor: unknown = undefined;
  autoAttachCoreAtConnection = true;
  coreAtConnection: unknown = null;
  openInspector = vi.fn();

  connectedCallback() {
    this.autoAttachCoreAtConnection = this.autoAttachCore;
    this.coreAtConnection = this.core;
  }
}

export const defineWebInspector = vi.fn(() => {
  if (!customElements.get(WEB_INSPECTOR_TAG)) {
    customElements.define(WEB_INSPECTOR_TAG, WebInspectorElement);
  }
});

export const configureWebInspectorElement = vi.fn(
  (
    inspector: HTMLElement & {
      autoAttachCore?: boolean;
      core?: unknown;
      defaultAnchor?: unknown;
    },
    core: unknown,
    _notificationContext?: unknown,
    options?: { defaultAnchor?: unknown },
  ) => {
    inspector.autoAttachCore = false;
    if (options && "defaultAnchor" in options) {
      inspector.defaultAnchor = options.defaultAnchor;
    }
    inspector.core = core;
    return inspector;
  },
);
