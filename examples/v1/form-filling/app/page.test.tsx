import { readFileSync } from "node:fs";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";

const popup = vi.hoisted(() => ({ props: {} as Record<string, unknown> }));

vi.mock("@copilotkit/react-core/v2", () => ({
  CopilotPopup: (props: Record<string, unknown>) => {
    popup.props = props;
    return null;
  },
  useAgentContext: () => {},
  useConfigureSuggestions: () => {},
}));
vi.mock("@/components/DemoHeader", () => ({ DemoHeader: () => null }));
vi.mock("@/components/IncidentReportForm", () => ({
  IncidentReportForm: () => null,
}));
vi.mock("@/components/RunError", () => ({
  MessageViewWithRunError: {},
  RunErrorProvider: ({ children }: { children: ReactNode }) => children,
}));

import Home from "./page";

const pageSource = readFileSync(new URL("./page.tsx", import.meta.url), "utf8");

test("renders the chat closed on the server, with the form unpadded", () => {
  const markup = renderToStaticMarkup(<Home />);

  expect(popup.props.open).toBe(false);
  expect(markup).not.toContain("xl:pr-[436px]");
});

test("opens the chat after mount only where the form stays clear of it", () => {
  expect(pageSource).not.toMatch(/useState\(true\)|defaultOpen/);
  expect(pageSource).toContain('const ROOM_FOR_CHAT = "(min-width: 1280px)";');
  expect(pageSource).toMatch(
    /useEffect\(\(\) => \{\s*if \(window\.matchMedia\(ROOM_FOR_CHAT\)\.matches\) setChatOpen\(true\);\s*\}, \[\]\);/,
  );
});
