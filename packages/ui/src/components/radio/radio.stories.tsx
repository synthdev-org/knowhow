import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import { Radio } from "./radio";

const meta = {
  title: "Components/Radio",
  component: Radio,
  tags: ["autodocs"],
  parameters: { layout: "centered" },
} satisfies Meta<typeof Radio>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  args: { name: "demo" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const radio = canvas.getByRole("radio");
    await expect(radio).not.toBeChecked();

    await userEvent.click(radio);
    await expect(radio).toBeChecked();
  },
};
export const Checked: Story = {
  args: { name: "demo", defaultChecked: true },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const radio = canvas.getByRole("radio");
    await expect(radio).toBeChecked();

    // Clicking an already-checked native radio is a no-op: it stays checked
    // (radios, unlike checkboxes/switches, never toggle back off via click).
    await userEvent.click(radio);
    await expect(radio).toBeChecked();
  },
};
export const Disabled: Story = {
  args: { name: "demo", disabled: true },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const radio = canvas.getByRole("radio");
    await expect(radio).toBeDisabled();
    await expect(radio).not.toBeChecked();
  },
};
