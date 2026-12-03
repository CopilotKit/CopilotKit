import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { Tabs } from "./tabs";

const tabs = [
  { id: "orders", label: "Orders", content: <p>Order list</p> },
  { id: "visualizer", label: "State Visualizer", content: <p>Flow chart</p> },
];

function render(activeTab: string) {
  return renderToStaticMarkup(
    <Tabs tabs={tabs} activeTab={activeTab} onTabChange={() => {}} />,
  );
}

test.each(["orders", "visualizer"])(
  "every aria-controls on the %s tab points at a panel in the page",
  (activeTab) => {
    const markup = render(activeTab);
    const controlled = [...markup.matchAll(/aria-controls="([^"]+)"/g)].map(
      (match) => match[1],
    );

    expect(controlled).toEqual([`tabpanel-${activeTab}`]);
    for (const id of controlled) {
      expect(markup).toContain(`id="${id}"`);
    }
    expect(markup).toMatch(
      new RegExp(
        `role="tab" id="tab-${activeTab}" aria-selected="true" aria-controls="tabpanel-${activeTab}"`,
      ),
    );
  },
);

test("keeps every tab in the tablist with the tab role", () => {
  const markup = render("orders");

  expect(markup.match(/role="tab"/g)).toHaveLength(2);
  expect(markup).toContain(">Orders</button>");
  expect(markup).toContain(">State Visualizer</button>");
});
