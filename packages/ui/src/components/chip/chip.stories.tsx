import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { Chip, ChipRemove } from "./chip";

const meta = {
  title: "Components/Chip",
  component: Chip,
  tags: ["autodocs"],
  parameters: { layout: "centered" },
  argTypes: {
    active: { control: "boolean" },
    disabled: { control: "boolean" },
  },
} satisfies Meta<typeof Chip>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  args: { children: "engineering" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const chip = canvas.getByText("engineering");
    await expect(chip).not.toHaveAttribute("aria-disabled");
    await expect(chip).not.toHaveClass("border-primary");
  },
};

export const Active: Story = {
  args: { active: true, children: "engineering" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const chip = canvas.getByText("engineering");
    await expect(chip).toHaveClass("border-primary");
    await expect(chip).toHaveClass("bg-surface");
    await expect(chip).toHaveClass("text-primary");
  },
};

export const Disabled: Story = {
  args: { disabled: true, children: "engineering" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const chip = canvas.getByText("engineering");
    await expect(chip).toHaveAttribute("aria-disabled", "true");
  },
};

export const Removable: Story = {
  render: (args) => (
    <Chip onClick={args.onClick}>
      pricing
      <ChipRemove>×</ChipRemove>
    </Chip>
  ),
  args: { onClick: fn() },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText("pricing")).toBeInTheDocument();
    const removeButton = canvas.getByText("×");

    await userEvent.click(removeButton);
    await expect(args.onClick).toHaveBeenCalledTimes(1);
  },
};
