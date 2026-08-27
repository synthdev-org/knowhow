import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";
import { Tooltip } from "./tooltip";

const meta = {
  title: "Components/Tooltip",
  component: Tooltip,
  tags: ["autodocs"],
  parameters: { layout: "centered" },
} satisfies Meta<typeof Tooltip>;

export default meta;
type Story = StoryObj<typeof meta>;

// Tooltip (packages/ui/src/components/tooltip/tooltip.tsx) is a plain,
// always-rendered <div> — no createPortal, no hover/focus trigger, no
// show/hide state. It's a static styled content box, so the only real
// contract to verify is the rendered content and its recipe classes.
export const Default: Story = {
  args: { children: "Rendered from search/app, not cached." },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const tooltip = canvas.getByText("Rendered from search/app, not cached.");

    expect(tooltip.tagName).toBe("DIV");
    expect(tooltip).toHaveClass("bg-foreground");
    expect(tooltip).toHaveClass("text-canvas");
    expect(tooltip).toHaveClass("text-xs");
    expect(tooltip).toHaveClass("[max-width:16rem]");
  },
};
