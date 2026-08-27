import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";
import { Navbar, NavbarItem } from "./navbar";

const meta = {
  title: "Components/Navbar",
  component: Navbar,
  tags: ["autodocs"],
  parameters: { layout: "padded" },
} satisfies Meta<typeof Navbar>;

export default meta;
type Story = StoryObj<typeof meta>;

// Note: NavbarItem is a plain div with no onClick wired in this story (it
// forwards arbitrary HTML props, but none are passed here), so there's no
// callback/active-state toggle to drive. This play function verifies the
// real prop-driven output instead: item order plus the active/locked classes.
export const Default: Story = {
  render: () => (
    <Navbar>
      <NavbarItem active>Wiki</NavbarItem>
      <NavbarItem>Search</NavbarItem>
      <NavbarItem>Admin</NavbarItem>
      <NavbarItem locked>Analytics (soon)</NavbarItem>
    </Navbar>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const wiki = canvas.getByText("Wiki");
    const search = canvas.getByText("Search");
    const admin = canvas.getByText("Admin");
    const analytics = canvas.getByText("Analytics (soon)");

    const items = [wiki, search, admin, analytics];
    for (let i = 0; i < items.length - 1; i++) {
      expect(
        items[i].compareDocumentPosition(items[i + 1]) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    }

    expect(wiki.className).toContain("bg-surface");
    expect(search.className).not.toContain("bg-surface");
    expect(admin.className).not.toContain("bg-surface");

    expect(analytics.className).toContain("cursor-not-allowed");
    expect(wiki.className).not.toContain("cursor-not-allowed");
    expect(search.className).not.toContain("cursor-not-allowed");
  },
};
