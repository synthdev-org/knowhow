import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";
import { Kicker } from "./kicker";

const meta = {
  title: "Components/Kicker",
  component: Kicker,
  tags: ["autodocs"],
  parameters: { layout: "centered" },
  argTypes: {
    tone: { control: "select", options: [undefined, "accent"] },
  },
} satisfies Meta<typeof Kicker>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  args: { children: "01 · Overview" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const kicker = canvas.getByText("01 · Overview");

    await expect(kicker).toHaveTextContent("01 · Overview");
    expect(kicker.className).not.toContain("text-accent");
  },
};

export const Accent: Story = {
  args: { tone: "accent", children: "01 · Overview" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const kicker = canvas.getByText("01 · Overview");

    await expect(kicker).toHaveTextContent("01 · Overview");
    expect(kicker.className).toContain("text-accent");
  },
};
