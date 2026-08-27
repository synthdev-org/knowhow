import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";
import { Streak, StreakCount, StreakLabel } from "./streak";

const meta = {
  title: "Engagement/Streak",
  component: Streak,
  tags: ["autodocs"],
  parameters: { layout: "centered" },
} satisfies Meta<typeof Streak>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  render: () => (
    <Streak>
      <StreakCount>12</StreakCount>
      <StreakLabel>day streak</StreakLabel>
    </Streak>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const count = canvas.getByText("12");
    const label = canvas.getByText("day streak");

    // Count and label render as the two parts, in that order, inside the
    // same Streak container.
    const streakEl = count.parentElement!;
    await expect(label.parentElement).toBe(streakEl);
    await expect(streakEl.children).toHaveLength(2);
    await expect(streakEl.children[0]).toBe(count);
    await expect(streakEl.children[1]).toBe(label);
  },
};
