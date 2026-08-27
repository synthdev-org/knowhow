import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";
import { AvatarGroup, AvatarGroupItem } from "./avatar-group";
import { Avatar } from "../avatar/avatar";

const meta = {
  title: "Components/AvatarGroup",
  component: AvatarGroup,
  tags: ["autodocs"],
  parameters: { layout: "centered" },
} satisfies Meta<typeof AvatarGroup>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  render: () => (
    // First avatar drops the AvatarGroupItem overlap class per the DS guide.
    <AvatarGroup>
      <Avatar>AB</Avatar>
      <AvatarGroupItem>
        <Avatar>CD</Avatar>
      </AvatarGroupItem>
      <AvatarGroupItem>
        <Avatar>EF</Avatar>
      </AvatarGroupItem>
    </AvatarGroup>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const overlapClass = "[margin-left:calc(-1_*_var(--ds-spacing-2xs))]";

    const first = canvas.getByText("AB");
    const second = canvas.getByText("CD");
    const third = canvas.getByText("EF");

    // Exactly three avatars are rendered in the group.
    expect(canvas.getAllByText(/^(AB|CD|EF)$/)).toHaveLength(3);

    // The first avatar is not wrapped in an overlap item.
    expect(first.parentElement).not.toHaveClass(overlapClass);
    // Subsequent avatars are wrapped in AvatarGroupItem, which applies the
    // negative-margin overlap + ring classes.
    expect(second.parentElement).toHaveClass(overlapClass);
    expect(second.parentElement).toHaveClass("rounded-full");
    expect(third.parentElement).toHaveClass(overlapClass);
  },
};
