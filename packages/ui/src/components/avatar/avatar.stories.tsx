import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";
import { Avatar, AvatarImg } from "./avatar";

const PLACEHOLDER_IMG =
  "data:image/svg+xml;utf8," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="56" height="56"><rect width="56" height="56" fill="#3b82f6"/><circle cx="28" cy="22" r="10" fill="#fff"/><rect x="10" y="36" width="36" height="18" rx="9" fill="#fff"/></svg>'
  );

const meta = {
  title: "Components/Avatar",
  component: Avatar,
  tags: ["autodocs"],
  parameters: { layout: "centered" },
  argTypes: {
    size: { control: "select", options: ["sm", "md", "lg"] },
  },
} satisfies Meta<typeof Avatar>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  args: { children: "AB" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const avatar = canvas.getByText("AB");
    expect(avatar).toHaveClass("rounded-full");
    expect(avatar).toHaveClass("[width:40px]");
  },
};

export const Small: Story = {
  args: { size: "sm", children: "AB" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const avatar = canvas.getByText("AB");
    expect(avatar).toHaveClass("[width:28px]");
    expect(avatar).toHaveClass("[height:28px]");
  },
};

export const Medium: Story = {
  args: { size: "md", children: "AB" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const avatar = canvas.getByText("AB");
    expect(avatar).toHaveClass("[width:40px]");
    expect(avatar).toHaveClass("[height:40px]");
  },
};

export const Large: Story = {
  args: { size: "lg", children: "AB" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const avatar = canvas.getByText("AB");
    expect(avatar).toHaveClass("[width:56px]");
    expect(avatar).toHaveClass("text-lg");
  },
};

export const WithImage: Story = {
  render: () => (
    <Avatar size="lg">
      <AvatarImg>
        <img src={PLACEHOLDER_IMG} alt="" className="w-full h-full [object-fit:cover] rounded-full block" />
      </AvatarImg>
    </Avatar>
  ),
  play: async ({ canvasElement }) => {
    const img = canvasElement.querySelector("img");
    expect(img).not.toBeNull();
    expect(img).toHaveAttribute("src", PLACEHOLDER_IMG);
    expect(img).toHaveAttribute("alt", "");
  },
};
