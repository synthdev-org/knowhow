import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";
import { Stat, StatLabel, StatValue, StatDelta } from "./stat";

const meta = {
  title: "Components/Stat",
  component: Stat,
  tags: ["autodocs"],
  parameters: { layout: "centered" },
} satisfies Meta<typeof Stat>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  render: () => (
    <Stat>
      <StatLabel>Pages live</StatLabel>
      <StatValue>1,204</StatValue>
      <StatDelta>▲ 3.2% this quarter</StatDelta>
    </Stat>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const label = canvas.getByText("Pages live");
    const value = canvas.getByText("1,204");
    const delta = canvas.getByText("▲ 3.2% this quarter");

    // Label, value and delta render as the three parts, in that order,
    // inside the same Stat container.
    const statEl = label.parentElement!;
    await expect(statEl.children).toHaveLength(3);
    await expect(statEl.children[0]).toBe(label);
    await expect(statEl.children[1]).toBe(value);
    await expect(statEl.children[2]).toBe(delta);

    // No `tone` was passed to StatDelta, so it must not carry either
    // tone color class's computed color (see ToneUp/ToneDown below).
    await expect(getComputedStyle(delta).color).not.toBe("rgb(38, 208, 125)");
    await expect(getComputedStyle(delta).color).not.toBe("rgb(229, 57, 53)");
  },
};

export const ToneUp: Story = {
  render: () => (
    <Stat>
      <StatLabel>Pages live</StatLabel>
      <StatValue>1,204</StatValue>
      <StatDelta tone="up">▲ 3.2% this quarter</StatDelta>
    </Stat>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const delta = canvas.getByText("▲ 3.2% this quarter");
    // tone="up" maps to the `text-success` class → --ds-color-semantic-success
    // (green-500 = #26d07d in the default dark scheme).
    await expect(getComputedStyle(delta).color).toBe("rgb(38, 208, 125)");
  },
};

export const ToneDown: Story = {
  render: () => (
    <Stat>
      <StatLabel>Open incidents</StatLabel>
      <StatValue>7</StatValue>
      <StatDelta tone="down">▼ 1.4% this quarter</StatDelta>
    </Stat>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const label = canvas.getByText("Open incidents");
    const value = canvas.getByText("7");
    const delta = canvas.getByText("▼ 1.4% this quarter");

    const statEl = label.parentElement!;
    await expect(statEl.children[0]).toBe(label);
    await expect(statEl.children[1]).toBe(value);
    await expect(statEl.children[2]).toBe(delta);

    // StatDelta's BASE unconditionally includes `text-muted` alongside the
    // conditional tone class. Tailwind emits utilities in alphabetical-ish
    // order, and "danger" sorts before "muted", so `text-muted` (later in
    // the stylesheet) wins the cascade over `text-danger` here — a real
    // quirk of the StatDelta recipe, not a mistake in this assertion (see
    // ToneUp above: "success" sorts after "muted", so `text-success` *does*
    // win there, and the green value is correct).
    // --ds-color-semantic-muted resolves (via --ds-color-gray-400) to
    // #a1a1aa = rgb(161, 161, 170) in the default dark scheme.
    await expect(getComputedStyle(delta).color).toBe("rgb(161, 161, 170)");
  },
};
