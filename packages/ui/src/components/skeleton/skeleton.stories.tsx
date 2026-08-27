import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect } from "storybook/test";
import { Skeleton } from "./skeleton";

const meta = {
  title: "Components/Skeleton",
  component: Skeleton,
  tags: ["autodocs"],
  parameters: { layout: "padded" },
} satisfies Meta<typeof Skeleton>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  render: () => <Skeleton style={{ maxWidth: "20rem" }} />,
  play: async ({ canvasElement }) => {
    // Storybook's test renderer wraps the story in its own container div(s),
    // so query for the element actually carrying the story's inline style
    // rather than assuming it's the first <div> descendant.
    const skeleton = canvasElement.querySelector('[style*="max-width"]') as HTMLElement;
    expect(skeleton).not.toBeNull();
    expect(skeleton.style.maxWidth).toBe("20rem");

    const style = getComputedStyle(skeleton);
    // h-4 = 1rem = 16px placeholder block height.
    expect(style.height).toBe("16px");
    // A visible placeholder tone (bg-overlay), not a transparent block.
    expect(style.backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
  },
};
export const Stack: Story = {
  render: () => (
    <div style={{ display: "flex", flexDirection: "column", gap: "0.5rem", maxWidth: "20rem" }}>
      <Skeleton />
      <Skeleton style={{ width: "80%" }} />
      <Skeleton style={{ width: "60%" }} />
    </div>
  ),
  play: async ({ canvasElement }) => {
    const container = canvasElement.querySelector('[style*="flex-direction"]') as HTMLElement;
    expect(container).not.toBeNull();
    const skeletons = Array.from(container.querySelectorAll(":scope > div")) as HTMLElement[];
    expect(skeletons).toHaveLength(3);

    // Decreasing widths, demonstrating a staggered loading placeholder stack.
    expect(skeletons[0].style.width).toBe("");
    expect(skeletons[1].style.width).toBe("80%");
    expect(skeletons[2].style.width).toBe("60%");
  },
};
