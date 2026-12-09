import { isPlatformBrowser } from "@angular/common";
import type { AbstractAgent } from "@ag-ui/client";
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  PLATFORM_ID,
  afterRenderEffect,
  computed,
  inject,
  input,
  signal,
  viewChild,
} from "@angular/core";
import { CopilotKit } from "@copilotkit/angular";
import {
  ɵMcpAppHost,
  ɵdialogRoleForMode,
  ɵshowDialogForMode,
} from "@copilotkit/mcp-apps-renderer/activity";
import { type MCPAppsSnapshotContent } from "./mcp-apps-content";
import { MCP_APPS_CONFIG } from "./mcp-apps-config";

/**
 * Angular draws the state; the shared `ɵMcpAppHost` owns the iframe, its size,
 * its display mode and the MCP session (scoped to the widget, Angular's
 * contract).
 *
 * The widget surface is a native `<dialog>`: inline it stays closed and
 * renders in normal flow, fullscreen opens it in the browser top layer, which
 * fills the viewport whatever containing block an ancestor establishes. The
 * iframe stays inside the dialog across transitions, so switching modes never
 * reloads the widget.
 */
@Component({
  selector: "copilot-mcp-apps-widget",
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <dialog
      #appContainer
      class="copilot-mcp-apps-container"
      [class.copilot-mcp-apps-container--fullscreen]="fullscreen()"
      [attr.role]="dialogRole()"
      [attr.aria-label]="
        fullscreen()
          ? 'Interactive MCP application, fullscreen'
          : 'Interactive MCP application'
      "
      (cancel)="onCancel($event)"
    >
      @if (fullscreen()) {
        <button
          #exitButton
          type="button"
          class="copilot-mcp-apps-exit-fullscreen"
          aria-label="Exit fullscreen"
          (click)="exitFullscreen()"
        >
          ×
        </button>
      }
      @if (isBrowser && state().loading) {
        <p class="copilot-mcp-apps-status" role="status" aria-live="polite">
          Loading MCP App…
        </p>
      }
      @if (state().error || state().contentError) {
        <p class="copilot-mcp-apps-error" role="alert">
          {{ state().error || state().contentError }}
        </p>
      }
    </dialog>
  `,
  styles: `
    /* Inline: the dialog stays closed (display: none by default) and renders as
       an in-flow block; it is never opened, so it never moves the focus. */
    .copilot-mcp-apps-container {
      display: block;
      position: static;
      width: 100%;
      max-width: none;
      max-height: none;
      min-height: 100px;
      margin: 0;
      padding: 0;
      border: 0;
      overflow: hidden;
      background: transparent;
      color: inherit;
    }

    /* Fullscreen: fill the viewport from the top layer. */
    .copilot-mcp-apps-container--fullscreen {
      position: fixed;
      inset: 0;
      width: 100vw;
      height: 100vh;
      overflow: auto;
      z-index: 2147483000;
      /* The chat's own background token, so the overlay does not flash white
         in dark mode. */
      background: var(--background, #fff);
    }

    .copilot-mcp-apps-exit-fullscreen {
      position: absolute;
      top: 8px;
      right: 8px;
      z-index: 1;
      display: flex;
      align-items: center;
      justify-content: center;
      width: 32px;
      height: 32px;
      padding: 0;
      border: 0;
      border-radius: 50%;
      background: rgba(0, 0, 0, 0.6);
      color: #fff;
      font-size: 18px;
      line-height: 1;
      cursor: pointer;
    }

    .copilot-mcp-apps-status,
    .copilot-mcp-apps-error {
      margin: 0;
      padding: 16px;
    }

    .copilot-mcp-apps-status {
      color: #525252;
    }

    .copilot-mcp-apps-error {
      color: #991b1b;
    }
  `,
})
export class CopilotMCPAppsWidget {
  readonly data = input.required<MCPAppsSnapshotContent>();
  readonly agent = input<AbstractAgent | undefined>();
  /** Omitted for direct widget use with external, prop-driven content. */
  readonly messageId = input<string>();

  protected readonly isBrowser = isPlatformBrowser(inject(PLATFORM_ID));
  private readonly app = new ɵMcpAppHost({
    host: inject(CopilotKit).core,
    sessionOptions: inject(MCP_APPS_CONFIG),
    scopeToWidget: true,
    iframeAttributes: {
      "data-testid": "mcp-app-iframe",
      title: "Interactive MCP application",
    },
    importRenderer: () => import("@copilotkit/mcp-apps-renderer"),
  });
  protected readonly state = signal(this.app.getState());
  // The display mode the session granted. The session owns the negotiation
  // (grant/refuse + host-context notification) and the host sizes the iframe;
  // this component only renders the surface for the mode.
  protected readonly fullscreen = computed(
    () => this.state().displayMode === "fullscreen",
  );
  protected readonly dialogRole = computed(() =>
    ɵdialogRoleForMode(this.state().displayMode),
  );
  private readonly appContainer =
    viewChild.required<ElementRef<HTMLDialogElement>>("appContainer");
  private readonly exitButton =
    viewChild<ElementRef<HTMLButtonElement>>("exitButton");

  constructor() {
    const unsubscribe = this.app.subscribe(() =>
      this.state.set(this.app.getState()),
    );
    inject(DestroyRef).onDestroy(() => {
      unsubscribe();
      this.app.destroy();
    });
    // Runs in the browser only, so nothing is created during SSR. Content
    // updates feed the existing session and never reload its iframe.
    afterRenderEffect(() => {
      this.app.setAgent(this.agent());
      this.app.setMessageId(this.messageId());
      this.app.setContent(this.data());
      this.app.setContainer(this.appContainer().nativeElement);
    });
    // Open the <dialog> surface for the granted mode. The host locks the page
    // scroll and follows viewport resizes while fullscreen; focus and Escape
    // come from the modal dialog itself.
    afterRenderEffect(() => {
      const mode = this.state().displayMode;
      ɵshowDialogForMode(this.appContainer().nativeElement, mode);
      // Escape reaches the modal dialog only while focus is on the host side;
      // inside the sandboxed widget the key never leaves the iframe. Landing
      // focus on the exit button makes Escape work from the moment of entry.
      if (mode === "fullscreen") this.exitButton()?.nativeElement.focus();
    });
  }

  /**
   * Host-initiated exit from fullscreen (close button or Escape). Routed
   * through the session so the host context is updated and the widget is
   * notified, exactly like a widget-initiated change.
   */
  protected exitFullscreen(): void {
    this.app.setDisplayMode("inline");
  }

  /** Escape on the modal dialog fires `cancel`; keep the dialog open and exit through the host. */
  protected onCancel(event: Event): void {
    event.preventDefault();
    this.exitFullscreen();
  }
}
