import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fireEvent, within } from "storybook/test";
import { Slider } from "./slider";

const meta = {
  title: "Components/Slider",
  component: Slider,
  tags: ["autodocs"],
  parameters: { layout: "padded" },
} satisfies Meta<typeof Slider>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  render: (args) => <Slider {...args} style={{ maxWidth: "20rem" }} />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const slider = canvas.getByRole("slider");
    // Native range input with no min/max/value set: HTML spec default is
    // min=0, max=100, value=halfway=50.
    await expect(slider).not.toBeDisabled();
    await expect(slider).toHaveValue("50");

    // Native range inputs aren't reliably steppable via synthetic keyboard
    // events in headless Chromium, so drive it the way a pointer-drag would:
    // dispatch the resulting `input`/`change` value directly.
    fireEvent.change(slider, { target: { value: "80" } });
    await expect(slider).toHaveValue("80");

    fireEvent.change(slider, { target: { value: "0" } });
    await expect(slider).toHaveValue("0");
  },
};

export const Disabled: Story = {
  args: { disabled: true },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const slider = canvas.getByRole("slider");
    await expect(slider).toBeDisabled();
    await expect(slider).toHaveValue("50");
  },
};
