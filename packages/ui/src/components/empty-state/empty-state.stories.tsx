import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";
import { EmptyState, EmptyStateIcon, EmptyStateTitle, EmptyStateDescription } from "./empty-state";

const meta = {
  title: "Components/EmptyState",
  component: EmptyState,
  tags: ["autodocs"],
  parameters: { layout: "padded" },
} satisfies Meta<typeof EmptyState>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  render: () => (
    <EmptyState>
      <EmptyStateIcon>?</EmptyStateIcon>
      <EmptyStateTitle>No pages yet</EmptyStateTitle>
      <EmptyStateDescription>
        This tenant hasn't gone live — structure hasn't been reconciled yet.
      </EmptyStateDescription>
    </EmptyState>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);

    const icon = canvas.getByText("?");
    const title = canvas.getByText("No pages yet");
    const description = canvas.getByText(
      /This tenant hasn't gone live — structure hasn't been reconciled yet\./,
    );
    await expect(icon).toBeInTheDocument();
    await expect(title).toBeInTheDocument();
    await expect(description).toBeInTheDocument();

    // The icon/title/description parts render in document order inside the
    // EmptyState shell - assert the structure, not just presence.
    const position = icon.compareDocumentPosition(title);
    await expect(position & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const position2 = title.compareDocumentPosition(description);
    await expect(position2 & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  },
};
