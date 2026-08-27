import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";
import { Text } from "./text";

const meta = {
  title: "Components/Text",
  component: Text,
  tags: ["autodocs"],
  parameters: { layout: "padded" },
  argTypes: {
    size: { control: "select", options: ["xs", "sm", "base", "lg"] },
    tone: { control: "select", options: ["default", "muted"] },
  },
} satisfies Meta<typeof Text>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  args: { children: "Body copy on the system's type scale." },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const text = canvas.getByText("Body copy on the system's type scale.");
    expect(text.tagName).toBe("DIV");
    expect(text).toHaveClass("text-base");
    expect(text).toHaveClass("text-foreground");
  },
};

export const Small: Story = {
  args: { size: "sm", children: "Small body copy." },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const text = canvas.getByText("Small body copy.");
    expect(text).toHaveClass("text-sm");
  },
};

export const Large: Story = {
  args: { size: "lg", children: "Large body copy." },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const text = canvas.getByText("Large body copy.");
    expect(text).toHaveClass("text-lg");
  },
};

export const Muted: Story = {
  args: { tone: "muted", children: "Muted body copy." },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const text = canvas.getByText("Muted body copy.");
    expect(text).toHaveClass("text-muted");
  },
};
