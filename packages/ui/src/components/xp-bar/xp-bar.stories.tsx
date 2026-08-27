import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";
import { XpBar, XpBarLabel, XpBarTrack, XpBarFill } from "./xp-bar";

const meta = {
  title: "Engagement/XpBar",
  component: XpBar,
  tags: ["autodocs"],
  parameters: { layout: "padded" },
} satisfies Meta<typeof XpBar>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  render: () => (
    <XpBar style={{ maxWidth: "20rem" }}>
      <XpBarLabel>
        <span>Level 4</span>
        <span>620 / 1000 XP</span>
      </XpBarLabel>
      <XpBarTrack>
        {/* data-testid: XpBarFill carries the progress value only via the
            --ds-xp CSS custom property, which has no accessible query — the
            component has no ARIA role/aria-valuenow, so this is the only
            reliable hook to assert against. */}
        <XpBarFill data-testid="xp-fill" style={{ ["--ds-xp" as string]: "62%" }} />
      </XpBarTrack>
    </XpBar>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);

    expect(canvas.getByText("Level 4")).toBeInTheDocument();
    const xpText = canvas.getByText("620 / 1000 XP");
    expect(xpText).toBeInTheDocument();

    const fill = canvas.getByTestId("xp-fill");
    expect(fill).toHaveClass("rounded-full");
    const percent = fill.style.getPropertyValue("--ds-xp");
    expect(percent).toBe("62%");

    // The displayed fraction and the fill's progress value agree.
    const [earned, total] = xpText.textContent!.split(" / ").map((part) => Number.parseInt(part, 10));
    expect(Math.round((earned / total) * 100)).toBe(Number.parseInt(percent, 10));
  },
};
