import { Component, input } from "@angular/core";
import { TestBed } from "@angular/core/testing";
import { beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import type { ActivityMessage } from "@ag-ui/core";
import { CopilotActivity, provideCopilotKit } from "@copilotkit/angular";
import type { RenderActivityMessageConfig } from "@copilotkit/angular";
import { createGenerativeUI } from "../catalog";
import { provideGenerativeUI } from "../provide";

@Component({
  selector: "test-text",
  template: `
    <p>{{ text() }}</p>
  `,
})
class Text {
  readonly text = input<string>();
}

const ui = createGenerativeUI({
  id: "app",
  components: {
    Text: { component: Text, props: z.object({ text: z.string() }) },
  },
});

@Component({
  selector: "test-wildcard-activity",
  template: `
    <div data-testid="wildcard-activity"></div>
  `,
})
class WildcardActivity {
  readonly activityType = input.required<string>();
  readonly content = input.required<unknown>();
  readonly message = input.required<ActivityMessage>();
  readonly agent = input<unknown>();
}

@Component({
  selector: "test-own-a2ui",
  template: `
    <div data-testid="own-a2ui"></div>
  `,
})
class OwnA2uiActivity {
  readonly activityType = input.required<string>();
  readonly content = input.required<unknown>();
  readonly message = input.required<ActivityMessage>();
  readonly agent = input<unknown>();
}

@Component({
  imports: [CopilotActivity],
  template: `
    <copilot-activity [message]="message" />
  `,
})
class Host {
  message!: ActivityMessage;
}

/**
 * The activity of a plain A2UI agent. `StandardUIMiddleware` keeps it in the
 * messages next to the `standard-ui` activity that draws the same surface.
 */
const a2uiActivity: ActivityMessage = {
  id: "a2ui-1",
  role: "activity",
  activityType: "a2ui-surface",
  content: {
    a2ui_operations: [
      {
        version: "1.0",
        createSurface: { surfaceId: "s1", catalogId: "app", components: [] },
      },
    ],
  },
};

const wildcard: RenderActivityMessageConfig = {
  activityType: "*",
  content: z.unknown(),
  component: WildcardActivity,
};

function render(
  renderActivityMessages: RenderActivityMessageConfig[],
  withGenerativeUI = true,
) {
  TestBed.configureTestingModule({
    providers: [
      provideCopilotKit({
        licenseKey: "ck_pub_000000000000000000000000",
        renderActivityMessages,
      }),
      ...(withGenerativeUI ? [provideGenerativeUI({ ui })] : []),
    ],
  });
  const fixture = TestBed.createComponent(Host);
  fixture.componentInstance.message = a2uiActivity;
  fixture.detectChanges();
  return fixture.nativeElement as HTMLElement;
}

describe("the a2ui-surface activity in the chat", () => {
  beforeEach(() => {
    TestBed.resetTestingModule();
  });

  it("draws nothing, also with a wildcard renderer, with provideGenerativeUI", () => {
    const element = render([wildcard]);

    expect(element.querySelector('[data-testid="wildcard-activity"]')).toBe(
      null,
    );
    expect(element.textContent?.trim()).toBe("");
  });

  it("still draws an app renderer for a2ui-surface", () => {
    const own: RenderActivityMessageConfig = {
      activityType: "a2ui-surface",
      content: z.unknown(),
      component: OwnA2uiActivity,
    };

    const element = render([wildcard, own]);

    expect(element.querySelector('[data-testid="own-a2ui"]')).not.toBe(null);
    expect(element.querySelector('[data-testid="wildcard-activity"]')).toBe(
      null,
    );
  });

  it("leaves it to the wildcard renderer without generative UI", () => {
    const element = render([wildcard], false);

    expect(element.querySelector('[data-testid="wildcard-activity"]')).not.toBe(
      null,
    );
  });
});
