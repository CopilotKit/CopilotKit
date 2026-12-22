import {
  Component,
  DestroyRef,
  ElementRef,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
  viewChild,
} from "@angular/core";
import { GENERATIVE_UI_ROOT_ID } from "@copilotkit/shared";
import { themeStyleSheet } from "@copilotkit/shared/generative-ui";
import {
  createRendererSurfaceHost,
  ɵisInDarkMode,
  ɵrendererTheme,
  ɵwatchDarkMode,
} from "@copilotkit/core/generative-ui";
import type {
  GenerativeUIRenderer,
  ManagedSurface,
} from "@copilotkit/core/generative-ui";
import { CopilotGenerativeUIChildren } from "./children.directive";
import type { GenerativeUIChildren } from "./children";
import { GENERATIVE_UI_CONFIG } from "./config";
import { GENERATIVE_UI_RUNTIME } from "./runtime";
import { GenerativeUIStyles } from "./styles";

const NO_ANCESTORS: readonly string[] = [];

/**
 * Experimental. Renders one surface: its root component and everything
 * under it. The chat card and `<copilot-generative-ui-surface>` use it; a
 * custom chat card renders the surface it gets with it.
 *
 * The host is the surface root. `display: contents` keeps it out of the
 * layout, and the `--a2ui-*` variables of the theme still reach every
 * component. The `a2ui-surface` class scopes the standard stylesheet.
 *
 * With `provideGenerativeUI({ renderer })`, the renderer draws the surface
 * in an element under the host, in place of the Standard UI components.
 */
@Component({
  selector: "copilot-generative-ui-surface-view",
  imports: [CopilotGenerativeUIChildren],
  template: `
    @if (renderer) {
      <div #rendererRoot data-generative-ui-renderer></div>
    } @else {
      <ng-container [copilotGenerativeUIChildren]="root()" />
    }
  `,
  host: {
    class: "a2ui-surface",
    style: "display: contents",
    "[attr.data-generative-ui-root]": "surface().surfaceId",
    "[attr.data-a2ui-theme]": "sheet()?.id",
  },
})
export class CopilotGenerativeUISurfaceView {
  readonly surface = input.required<ManagedSurface>();

  readonly #runtime = inject(GENERATIVE_UI_RUNTIME);
  readonly #styles = inject(GenerativeUIStyles);
  /** The renderer of `provideGenerativeUI({ renderer })`, if any. */
  protected readonly renderer = inject(GENERATIVE_UI_CONFIG, {
    optional: true,
  })?.renderer;
  protected readonly rendererRoot =
    viewChild<ElementRef<HTMLElement>>("rendererRoot");

  /** The theme as a stylesheet, so its `dark` values apply in dark mode only. */
  protected readonly sheet = computed(
    () => themeStyleSheet(this.#runtime.theme()),
    { equal: (a, b) => a?.id === b?.id },
  );

  protected readonly root = computed<GenerativeUIChildren>(() => ({
    surface: this.surface(),
    basePath: undefined,
    ancestors: NO_ANCESTORS,
    value: GENERATIVE_UI_ROOT_ID,
  }));

  constructor() {
    effect((onCleanup) => {
      const sheet = this.sheet();
      if (sheet) {
        onCleanup(this.#styles.acquire(`a2ui-theme-${sheet.id}`, sheet.css));
      }
    });
    if (this.renderer) this.#drawWithRenderer(this.renderer);
  }

  /**
   * Mounts the renderer after the first render, in the browser only. It
   * follows the surface, the theme and dark mode, and is disposed with
   * this view.
   */
  #drawWithRenderer(renderer: GenerativeUIRenderer) {
    const runtime = this.#runtime;
    const host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
    const isDark = signal(false);
    // A stable object: the renderer gets a theme update only when it changes.
    const theme = computed(() => ɵrendererTheme(runtime.theme(), isDark()));
    const options = computed(() => {
      const surface = this.surface();
      return {
        getSurface: () => surface,
        agentId: surface.agentId,
        theme: theme(),
      };
    });
    let surfaceHost: ReturnType<typeof createRendererSurfaceHost> | undefined;
    let stopWatchingDarkMode: (() => void) | undefined;

    afterNextRender(() => {
      const target = this.rendererRoot()?.nativeElement;
      if (!target) return;
      // Dark mode: the host, or an ancestor, has the `dark` class.
      isDark.set(ɵisInDarkMode(host));
      stopWatchingDarkMode = ɵwatchDarkMode(host, (next) => isDark.set(next));
      surfaceHost = createRendererSurfaceHost({
        element: target,
        renderer,
        subscribe: (listener) => runtime.manager.subscribe(listener),
        forwardEvent: runtime.forwardEvent,
        reportError: runtime.reportError,
        ...untracked(options),
      });
    });
    effect(() => {
      const next = options();
      untracked(() => surfaceHost?.update(next));
    });
    inject(DestroyRef).onDestroy(() => {
      stopWatchingDarkMode?.();
      surfaceHost?.dispose();
    });
  }
}
