import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect } from "storybook/test";
import { Progress, ProgressFill } from "./progress";

const meta = {
  title: "Components/Progress",
  component: Progress,
  tags: ["autodocs"],
  parameters: { layout: "padded" },
} satisfies Meta<typeof Progress>;

export default meta;
type Story = StoryObj<typeof meta>;

// Note: Progress/ProgressFill are plain divs with no role="progressbar" or
// aria-valuenow/min/max wired up (confirmed by reading progress.tsx) — the
// only signal of "how full" is the fill's inline width style, so that's
// what this play function asserts against the story's own 65% arg.
export const Default: Story = {
  render: () => (
    <Progress style={{ maxWidth: "20rem" }}>
      <ProgressFill style={{ width: "65%" }} />
    </Progress>
  ),
  play: async ({ canvasElement }) => {
    const fill = canvasElement.querySelector<HTMLElement>(".bg-primary");
    expect(fill).toBeTruthy();
    await expect(fill?.style.width).toBe("65%");
  },
};
