import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";
import { Leaderboard, LeaderboardRow, LeaderboardRank, LeaderboardName, LeaderboardScore } from "./leaderboard";

const meta = {
  title: "Engagement/Leaderboard",
  component: Leaderboard,
  tags: ["autodocs"],
  parameters: { layout: "padded" },
} satisfies Meta<typeof Leaderboard>;

export default meta;
type Story = StoryObj<typeof meta>;

const ROWS = [
  { rank: 1, name: "Priya", score: "1,204" },
  { rank: 2, name: "Sam", score: "980" },
  { rank: 3, name: "Andy", score: "845" },
];

export const Default: Story = {
  render: () => (
    <Leaderboard style={{ maxWidth: "24rem" }}>
      {ROWS.map((row) => (
        <LeaderboardRow key={row.rank} place={row.rank === 1 ? "leader" : undefined}>
          <LeaderboardRank>{row.rank}</LeaderboardRank>
          <LeaderboardName>{row.name}</LeaderboardName>
          <LeaderboardScore>{row.score}</LeaderboardScore>
        </LeaderboardRow>
      ))}
    </Leaderboard>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);

    // Rank/name/score render for every row, and each name sits in DOM order
    // matching ROWS (1st -> 3rd), proving rows aren't shuffled.
    const nameEls = ROWS.map((row) => canvas.getByText(row.name));
    for (let i = 0; i < nameEls.length - 1; i++) {
      expect(
        nameEls[i].compareDocumentPosition(nameEls[i + 1]) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    }

    ROWS.forEach((row) => {
      expect(canvas.getByText(String(row.rank))).toBeInTheDocument();
      expect(canvas.getByText(row.score)).toBeInTheDocument();
    });

    // Only the #1 row (Priya) carries the "leader" styling.
    const leaderRow = canvas.getByText("Priya").parentElement;
    expect(leaderRow?.className).toContain("bg-warning");

    const secondRow = canvas.getByText("Sam").parentElement;
    const thirdRow = canvas.getByText("Andy").parentElement;
    expect(secondRow?.className).not.toContain("bg-warning");
    expect(thirdRow?.className).not.toContain("bg-warning");
  },
};
