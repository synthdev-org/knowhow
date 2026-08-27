import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import { Topbar } from "./topbar";
import { Heading } from "../heading/heading";
import { Input } from "../input/input";
import { Avatar } from "../avatar/avatar";

const meta = {
  title: "Components/Topbar",
  component: Topbar,
  tags: ["autodocs"],
  parameters: { layout: "fullscreen" },
} satisfies Meta<typeof Topbar>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  render: () => (
    <Topbar>
      <Heading size="lg">knowhow</Heading>
      <Input placeholder="Search…" style={{ maxWidth: "20rem" }} />
      <Avatar size="sm">AB</Avatar>
    </Topbar>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);

    // Structural: brand, search, and identity are all present in one bar.
    const brand = canvas.getByText("knowhow");
    const search = canvas.getByPlaceholderText("Search…");
    const avatar = canvas.getByText("AB");

    expect(brand.tagName).toBe("DIV");
    expect(brand).toHaveClass("text-lg");

    const bar = brand.parentElement as HTMLElement;
    expect(bar).toHaveClass("justify-between");
    expect(bar.contains(search)).toBe(true);
    expect(bar.contains(avatar)).toBe(true);

    // Search is a real, usable input within the bar.
    expect(search).toBeEnabled();
    expect(search).toHaveValue("");
    await userEvent.type(search, "pricing engine");
    await expect(search).toHaveValue("pricing engine");
  },
};
