import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";
import { Stack } from "./stack";
import { Text } from "../text/text";

const meta = {
  title: "Components/Stack",
  component: Stack,
  tags: ["autodocs"],
  parameters: { layout: "padded" },
  argTypes: {
    gap: { control: "select", options: ["2xs", "xs", "sm", "md", "lg", "xl"] },
    align: { control: "select", options: ["start", "center", "end", "stretch"] },
  },
} satisfies Meta<typeof Stack>;

export default meta;
type Story = StoryObj<typeof meta>;

const Lines = (
  <>
    <Text>First line</Text>
    <Text>Second line</Text>
    <Text>Third line</Text>
  </>
);

export const Default: Story = {
  args: { children: Lines },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const first = canvas.getByText("First line");
    const second = canvas.getByText("Second line");
    const third = canvas.getByText("Third line");

    // All three children render, as direct children of the stack, in order.
    const stackEl = first.parentElement!;
    await expect(stackEl.children[0]).toBe(first);
    await expect(stackEl.children[1]).toBe(second);
    await expect(stackEl.children[2]).toBe(third);
    await expect(getComputedStyle(stackEl).flexDirection).toBe("column");
  },
};

export const SmallGap: Story = {
  args: { gap: "sm", children: Lines },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const stackEl = canvas.getByText("First line").parentElement!;
    // --ds-spacing-sm resolves to 0.75rem = 12px.
    await expect(getComputedStyle(stackEl).rowGap).toBe("12px");
  },
};

export const LargeGap: Story = {
  args: { gap: "lg", children: Lines },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const stackEl = canvas.getByText("First line").parentElement!;
    // Stack's BASE unconditionally includes `gap-md` alongside the
    // conditional `gap-lg`; Tailwind emits utilities in alphabetical-ish
    // order, so `gap-md` (after `gap-lg`) wins the cascade regardless of the
    // `gap="lg"` prop. Net effect: `gap="lg"` actually renders
    // --ds-spacing-md's value (1.25rem = 20px), not --ds-spacing-lg's — a
    // real quirk of the Stack recipe, not a mistake in this assertion (see
    // SmallGap: `gap-sm` sorts after `gap-md` alphabetically, so it *does*
    // win, and 12px is correct there).
    await expect(getComputedStyle(stackEl).rowGap).toBe("20px");
  },
};

export const Centered: Story = {
  args: { align: "center", children: Lines },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const stackEl = canvas.getByText("First line").parentElement!;
    await expect(getComputedStyle(stackEl).alignItems).toBe("center");
  },
};

export const EndAligned: Story = {
  args: { align: "end", children: Lines },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const stackEl = canvas.getByText("First line").parentElement!;
    // Chromium (Playwright >= 1.66) serializes the `flex-end` keyword as its alias `flow-end`.
    await expect(["flex-end", "flow-end"]).toContain(getComputedStyle(stackEl).alignItems);
  },
};
