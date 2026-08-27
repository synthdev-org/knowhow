import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";
import { Count } from "./count";

const meta = {
  title: "Components/Count",
  component: Count,
  tags: ["autodocs"],
  parameters: { layout: "centered" },
  argTypes: {
    dot: { control: "boolean" },
  },
} satisfies Meta<typeof Count>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  args: { children: "3" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const count = canvas.getByText("3");
    await expect(count).not.toHaveClass("bg-danger");
  },
};

export const Dot: Story = {
  args: { dot: true },
  play: async ({ canvasElement }) => {
    // Dot renders no children - it's a bare colored indicator, so there's no
    // accessible text/role to query; select it as the sole child of the
    // decorator's data-ds scope instead.
    const dot = canvasElement.querySelector('[data-ds="knowhow"] > div');
    await expect(dot).not.toBeNull();
    await expect(dot as Element).toHaveClass("bg-danger");
    await expect(dot).toHaveTextContent("");
  },
};
