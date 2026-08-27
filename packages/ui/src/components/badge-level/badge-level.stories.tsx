import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";
import { BadgeLevel } from "./badge-level";

const meta = {
  title: "Engagement/BadgeLevel",
  component: BadgeLevel,
  tags: ["autodocs"],
  parameters: { layout: "centered" },
  argTypes: {
    tier: { control: "select", options: ["bronze", "silver", "gold"] },
  },
} satisfies Meta<typeof BadgeLevel>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  args: { children: "Level 12" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const badge = canvas.getByText("Level 12");
    // No tier given: falls back to the base recipe's accent (gold-equivalent) background.
    expect(badge).toHaveClass("[background:var(--ds-color-semantic-accent)]");
    expect(badge).toHaveClass("text-canvas");
  },
};

export const Bronze: Story = {
  args: { tier: "bronze", children: "Bronze" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const badge = canvas.getByText("Bronze");
    expect(badge).toHaveClass("[background:var(--ds-color-semantic-warning)]");
  },
};

export const Silver: Story = {
  args: { tier: "silver", children: "Silver" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const badge = canvas.getByText("Silver");
    expect(badge).toHaveClass("[background:var(--ds-color-semantic-muted)]");
  },
};

export const Gold: Story = {
  args: { tier: "gold", children: "Gold" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const badge = canvas.getByText("Gold");
    expect(badge).toHaveClass("[background:var(--ds-color-semantic-accent)]");
  },
};
