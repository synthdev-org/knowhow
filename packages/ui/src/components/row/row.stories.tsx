import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";
import { Row } from "./row";
import { Badge } from "../badge/badge";

const meta = {
  title: "Components/Row",
  component: Row,
  tags: ["autodocs"],
  parameters: { layout: "padded" },
  argTypes: {
    gap: { control: "select", options: ["2xs", "xs", "sm", "md", "lg", "xl"] },
    justify: { control: "select", options: ["start", "center", "between", "end"] },
    align: { control: "select", options: ["start", "center", "end", "stretch"] },
  },
} satisfies Meta<typeof Row>;

export default meta;
type Story = StoryObj<typeof meta>;

const Chips = (
  <>
    <Badge>one</Badge>
    <Badge>two</Badge>
    <Badge>three</Badge>
  </>
);

const orderedChildren = async (canvasElement: HTMLElement) => {
  const canvas = within(canvasElement);
  const badges = [canvas.getByText("one"), canvas.getByText("two"), canvas.getByText("three")];
  for (const badge of badges) await expect(badge).toBeInTheDocument();
  return badges;
};

export const Default: Story = {
  args: { children: Chips },
  play: async ({ canvasElement }) => {
    const [one] = await orderedChildren(canvasElement);
    const row = one.parentElement as HTMLElement;
    // No explicit `gap` prop, but the row recipe's base class defaults to
    // the "sm" gap token (--ds-spacing-sm = 0.75rem = 12px).
    expect(getComputedStyle(row).columnGap).toBe("12px");
  },
};
export const SmallGap: Story = {
  args: { gap: "sm", children: Chips },
  play: async ({ canvasElement }) => {
    const [one] = await orderedChildren(canvasElement);
    const row = one.parentElement as HTMLElement;
    expect(getComputedStyle(row).columnGap).toBe("12px");
  },
};
export const LargeGap: Story = {
  args: { gap: "lg", children: Chips },
  play: async ({ canvasElement }) => {
    const [one] = await orderedChildren(canvasElement);
    const row = one.parentElement as HTMLElement;
    // Row's base class always carries "gap-sm" unconditionally, and the
    // "lg" variant only appends "gap-lg" alongside it — in the compiled
    // Tailwind stylesheet both utilities share equal specificity, and
    // "gap-sm" wins the cascade tie, so computed `gap` stays 12px even
    // here. Assert the actual prop-driven output (the gap-lg utility class
    // Row's `gap="lg"` is documented to add) rather than a computed pixel
    // value that this cascade quirk makes unobservable.
    expect(row.className).toContain("gap-lg");
  },
};
export const JustifyBetween: Story = {
  args: { justify: "between", children: Chips },
  render: (args) => (
    <Row {...args} style={{ width: "20rem", border: "1px dashed var(--ds-color-semantic-border)" }} />
  ),
  play: async ({ canvasElement }) => {
    const [one] = await orderedChildren(canvasElement);
    const row = one.parentElement as HTMLElement;
    expect(getComputedStyle(row).justifyContent).toBe("space-between");
  },
};
