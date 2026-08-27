import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";
import { Sidebar, SidebarItem } from "./sidebar";

const meta = {
  title: "Components/Sidebar",
  component: Sidebar,
  tags: ["autodocs"],
  parameters: { layout: "padded" },
} satisfies Meta<typeof Sidebar>;

export default meta;
type Story = StoryObj<typeof meta>;

const ITEM_LABELS = ["Overview", "Engineering", "Pricing", "Connectors"];

export const Default: Story = {
  render: () => (
    <Sidebar style={{ width: "16rem" }}>
      <SidebarItem>Overview</SidebarItem>
      <SidebarItem>Engineering</SidebarItem>
      <SidebarItem>Pricing</SidebarItem>
      <SidebarItem>Connectors</SidebarItem>
    </Sidebar>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const items = ITEM_LABELS.map((label) => canvas.getByText(label));
    for (const item of items) await expect(item).toBeInTheDocument();

    // Structural nav renders in order, and with no item marked active none
    // is visually distinguished from the others.
    const colors = items.map((item) => getComputedStyle(item).color);
    expect(new Set(colors).size).toBe(1);
  },
};

export const ActiveItem: Story = {
  render: () => (
    <Sidebar style={{ width: "16rem" }}>
      <SidebarItem active>Overview</SidebarItem>
      <SidebarItem>Engineering</SidebarItem>
      <SidebarItem>Pricing</SidebarItem>
      <SidebarItem>Connectors</SidebarItem>
    </Sidebar>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const active = canvas.getByText("Overview");
    const inactive = canvas.getByText("Engineering");

    // active=true visually distinguishes the item (text color and
    // background both change per the "item-active" recipe state).
    expect(getComputedStyle(active).color).not.toBe(getComputedStyle(inactive).color);
    expect(getComputedStyle(active).backgroundColor).not.toBe(
      getComputedStyle(inactive).backgroundColor,
    );
  },
};
