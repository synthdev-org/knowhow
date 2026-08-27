import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";
import { Readout, ReadoutValue, ReadoutLabel } from "./readout";

const meta = {
  title: "Components/Readout",
  component: Readout,
  tags: ["autodocs"],
  parameters: { layout: "centered" },
} satisfies Meta<typeof Readout>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  render: () => (
    <Readout>
      <ReadoutValue>42s</ReadoutValue>
      <ReadoutLabel>Avg render (p95)</ReadoutLabel>
    </Readout>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const value = canvas.getByText("42s");
    const label = canvas.getByText("Avg render (p95)");
    await expect(value).toBeInTheDocument();
    await expect(label).toBeInTheDocument();

    // The value and label are paired: both are direct children of the same
    // <Readout> container.
    expect(value.parentElement).toBe(label.parentElement);
  },
};
