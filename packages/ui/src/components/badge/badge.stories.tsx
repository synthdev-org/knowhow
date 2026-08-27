import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";
import { Badge } from "./badge";

const meta = {
  title: "Components/Badge",
  component: Badge,
  tags: ["autodocs"],
  parameters: { layout: "centered" },
  argTypes: {
    tone: { control: "select", options: ["danger", "neutral", "primary", "success"] },
  },
} satisfies Meta<typeof Badge>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  args: { children: "Neutral" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const badge = canvas.getByText("Neutral");
    expect(badge).toHaveClass("rounded-full");
    expect(badge).not.toHaveClass("text-canvas");
  },
};

export const Neutral: Story = {
  args: { tone: "neutral", children: "Neutral" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const badge = canvas.getByText("Neutral");
    expect(badge).toHaveClass("rounded-full");
    expect(badge).not.toHaveClass("text-canvas");
  },
};

export const Primary: Story = {
  args: { tone: "primary", children: "Primary" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const badge = canvas.getByText("Primary");
    expect(badge).toHaveClass("text-canvas");
    expect(badge).toHaveClass("[background:var(--ds-color-semantic-primary)]");
  },
};

export const Success: Story = {
  args: { tone: "success", children: "Success" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const badge = canvas.getByText("Success");
    expect(badge).toHaveClass("text-canvas");
    expect(badge).toHaveClass("[background:var(--ds-color-semantic-success)]");
  },
};

export const Danger: Story = {
  args: { tone: "danger", children: "Danger" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const badge = canvas.getByText("Danger");
    expect(badge).toHaveClass("text-canvas");
    expect(badge).toHaveClass("[background:var(--ds-color-semantic-danger)]");
  },
};
