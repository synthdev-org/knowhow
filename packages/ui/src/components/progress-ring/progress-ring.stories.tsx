import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";
import { ProgressRing, ProgressRingValue } from "./progress-ring";

const meta = {
  title: "Engagement/ProgressRing",
  component: ProgressRing,
  tags: ["autodocs"],
  parameters: { layout: "centered" },
} satisfies Meta<typeof ProgressRing>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  render: () => (
    <ProgressRing style={{ ["--ds-ring" as string]: "65%" }}>
      <ProgressRingValue>65%</ProgressRingValue>
    </ProgressRing>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText("65%")).toBeInTheDocument();

    const ring = canvasElement.querySelector('[style*="--ds-ring"]') as HTMLElement;
    expect(ring).not.toBeNull();
    await expect(ring.style.getPropertyValue("--ds-ring")).toBe("65%");
    await expect(getComputedStyle(ring).backgroundImage).toContain("conic-gradient");
  },
};
