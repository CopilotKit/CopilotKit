import { fireEvent, render } from "@testing-library/react";
import { expect, test } from "vitest";
import { Avatar } from "./Avatar";

test("falls back to initials when the photo fails, and tries a new photo", () => {
  const view = render(
    <Avatar
      name="Ada King Lovelace"
      image="https://example.com/a.png"
      size="sm"
    />,
  );
  fireEvent.error(view.container.querySelector("img")!);
  expect(view.container.querySelector("img")).toBeNull();
  expect(view.container.textContent).toBe("AL");

  view.rerender(
    <Avatar
      name="Ada King Lovelace"
      image="https://example.com/b.png"
      size="sm"
    />,
  );
  expect(view.container.querySelector("img")?.getAttribute("src")).toBe(
    "https://example.com/b.png",
  );
  view.unmount();
});
