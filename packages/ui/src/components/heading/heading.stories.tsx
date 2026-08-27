import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";
import { Heading } from "./heading";

const meta = {
  title: "Components/Heading",
  component: Heading,
  tags: ["autodocs"],
  parameters: { layout: "padded" },
  argTypes: {
    size: { control: "select", options: ["lg", "xl", "2xl", "display"] },
  },
} satisfies Meta<typeof Heading>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  args: { children: "Pricing engine" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const heading = canvas.getByText("Pricing engine");
    // No `as` prop given, so it renders the default "div" tag, not a real
    // <h1>-<h6> heading element.
    await expect(heading.tagName).toBe("DIV");
  },
};

export const Large: Story = {
  args: { size: "lg", children: "Pricing engine" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const heading = canvas.getByText("Pricing engine");
    await expect(heading).toHaveClass("text-lg");
  },
};

export const ExtraLarge: Story = {
  args: { size: "xl", children: "Pricing engine" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const heading = canvas.getByText("Pricing engine");
    await expect(heading).toHaveClass("text-xl");
  },
};

export const TwoXLarge: Story = {
  args: { size: "2xl", children: "Pricing engine" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const heading = canvas.getByText("Pricing engine");
    await expect(heading).toHaveClass("text-2xl");
  },
};

export const Display: Story = {
  args: { size: "display", children: "Pricing engine" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const heading = canvas.getByText("Pricing engine");
    await expect(heading).toHaveClass("text-display");
  },
};
