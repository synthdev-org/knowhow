import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import { Textarea } from "./textarea";

const meta = {
  title: "Components/Textarea",
  component: Textarea,
  tags: ["autodocs"],
  parameters: { layout: "padded" },
} satisfies Meta<typeof Textarea>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  args: { placeholder: "Describe the structural change…" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const textarea = canvas.getByPlaceholderText("Describe the structural change…");

    expect(textarea).toBeEnabled();
    expect(textarea).toHaveValue("");

    await userEvent.type(textarea, "Merge duplicate pages{enter}into one canonical page.");
    await expect(textarea).toHaveValue("Merge duplicate pages\ninto one canonical page.");
  },
};

export const Disabled: Story = {
  args: { placeholder: "Disabled", disabled: true },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const textarea = canvas.getByPlaceholderText("Disabled");

    await expect(textarea).toBeDisabled();
    await expect(textarea).toHaveValue("");
  },
};
