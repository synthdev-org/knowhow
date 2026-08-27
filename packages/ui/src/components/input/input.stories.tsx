import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import { Input } from "./input";

const meta = {
  title: "Components/Input",
  component: Input,
  tags: ["autodocs"],
  parameters: { layout: "padded" },
} satisfies Meta<typeof Input>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  args: { placeholder: "Search the knowledge base…" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const input = canvas.getByPlaceholderText("Search the knowledge base…");

    expect(input).toBeEnabled();
    expect(input).toHaveValue("");

    await userEvent.type(input, "pricing engine");
    await expect(input).toHaveValue("pricing engine");
  },
};

export const Disabled: Story = {
  args: { placeholder: "Disabled", disabled: true },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const input = canvas.getByPlaceholderText("Disabled");

    await expect(input).toBeDisabled();
    await expect(input).toHaveValue("");
  },
};
