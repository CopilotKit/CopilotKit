import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "../dropdown-menu";

// CopilotPopupView / CopilotSidebarView render a fixed overlay at
// cpk:z-[1200]. Dropdown content portals to document.body, outside that
// stacking context, so it must sit above 1200 or a menu opened from
// inside the popup/sidebar paints underneath the overlay (#8991).
describe("DropdownMenuContent layering", () => {
  it("renders portaled content and sub-content above the popup overlay", () => {
    render(
      <DropdownMenu open>
        <DropdownMenuTrigger>Open</DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem>Item</DropdownMenuItem>
          <DropdownMenuSub open>
            <DropdownMenuSubTrigger>More</DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              <DropdownMenuItem>Sub item</DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        </DropdownMenuContent>
      </DropdownMenu>,
    );

    const content = document.querySelector(
      "[data-slot='dropdown-menu-content']",
    );
    const subContent = document.querySelector(
      "[data-slot='dropdown-menu-sub-content']",
    );
    expect(screen.getByText("Item")).toBeTruthy();
    expect(content?.className).toContain("cpk:z-[1300]");
    expect(content?.className).not.toContain("cpk:z-50");
    expect(subContent?.className).toContain("cpk:z-[1300]");
    expect(subContent?.className).not.toContain("cpk:z-50");
  });
});
