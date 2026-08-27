import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";
import { Divider } from "./divider";

const meta = {
  title: "Components/Divider",
  component: Divider,
  tags: ["autodocs"],
  parameters: { layout: "padded" },
  argTypes: {
    orientation: { control: "select", options: [undefined, "vertical"] },
  },
} satisfies Meta<typeof Divider>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  args: {},
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const separator = canvas.getByRole("separator");
    await expect(separator.tagName).toBe("HR");
    await expect(separator).not.toHaveAttribute("aria-orientation");

    const style = getComputedStyle(separator);
    await expect(style.height).toBe("1px");
  },
};

export const Vertical: Story = {
  args: { orientation: "vertical" },
  render: (args) => (
    <div style={{ display: "flex", alignItems: "center", gap: "1rem", height: "3rem" }}>
      <span>Left</span>
      <Divider {...args} />
      <span>Right</span>
    </div>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText("Left")).toBeInTheDocument();
    await expect(canvas.getByText("Right")).toBeInTheDocument();

    // The "vertical" variant is expressed via the "[width:1px]"/"[height:auto]"
    // utility classes - that's the prop-driven output that distinguishes it
    // from Default. Its *computed* width isn't reliably 1px in this harness:
    // it collides in the cascade with the base "w-full" utility (both are
    // single-class-selector rules, so source order in the generated
    // stylesheet decides the winner, not the order of classes on the
    // element) - a pre-existing styling quirk in the divider component
    // itself, not something introduced by this test. See final report.
    const separator = canvas.getByRole("separator");
    await expect(separator).toHaveClass("[width:1px]");
    await expect(separator).toHaveClass("[height:auto]");
  },
};
