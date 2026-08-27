import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";
import { Menu, MenuItem, MenuSeparator } from "./menu";

const meta = {
  title: "Components/Menu",
  component: Menu,
  tags: ["autodocs"],
  parameters: { layout: "centered" },
} satisfies Meta<typeof Menu>;

export default meta;
type Story = StoryObj<typeof meta>;

// Note: Menu/MenuItem are plain, always-rendered divs with no built-in
// open/close state, trigger, or portal (confirmed by reading menu.tsx — no
// createPortal, no role, no click handling wired up). There's no disclosure
// behavior to drive here, so this play function verifies the real
// prop-driven output instead: item order/content and the danger tone class.
export const Default: Story = {
  render: () => (
    <Menu>
      <MenuItem>View page</MenuItem>
      <MenuItem>Copy link</MenuItem>
      <MenuSeparator />
      <MenuItem>Propose structural change</MenuItem>
      <MenuItem tone="danger">Delete page</MenuItem>
    </Menu>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const labels = ["View page", "Copy link", "Propose structural change", "Delete page"];
    const items = labels.map((label) => canvas.getByText(label));

    for (let i = 0; i < items.length - 1; i++) {
      expect(
        items[i].compareDocumentPosition(items[i + 1]) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    }

    const deleteItem = canvas.getByText("Delete page");
    expect(deleteItem.className).toContain("text-danger");

    const viewItem = canvas.getByText("View page");
    expect(viewItem.className).not.toContain("text-danger");
  },
};
