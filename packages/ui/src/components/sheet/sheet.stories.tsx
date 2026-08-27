import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";
import { Sheet, SheetOverlay, SheetPanel } from "./sheet";
import { Heading } from "../heading/heading";
import { Text } from "../text/text";

const meta = {
  title: "Components/Sheet",
  component: Sheet,
  tags: ["autodocs"],
  parameters: { layout: "fullscreen" },
} satisfies Meta<typeof Sheet>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  render: () => (
    <div style={{ position: "relative", minHeight: "24rem" }}>
      <Sheet style={{ position: "absolute" }}>
        <SheetOverlay />
        <SheetPanel>
          <Heading size="lg">Page details</Heading>
          <Text tone="muted" size="sm">
            Structural metadata for this page, including its stable ID and source links.
          </Text>
        </SheetPanel>
      </Sheet>
    </div>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText("Page details")).toBeInTheDocument();
    await expect(canvas.getByText(/Structural metadata/)).toBeInTheDocument();

    const panel = canvas.getByText("Page details").parentElement as HTMLElement;
    const style = getComputedStyle(panel);
    // Default docks right: a left border, no right border.
    expect(style.borderLeftWidth).toBe("1px");
    expect(style.borderRightWidth).toBe("0px");
  },
};

export const LeftDocked: Story = {
  render: () => (
    <div style={{ position: "relative", minHeight: "24rem" }}>
      <Sheet style={{ position: "absolute" }}>
        <SheetOverlay />
        <SheetPanel side="left">
          <Heading size="lg">Navigation</Heading>
          <Text tone="muted" size="sm">
            A sheet docked to the left instead of the default right side.
          </Text>
        </SheetPanel>
      </Sheet>
    </div>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText("Navigation")).toBeInTheDocument();

    const panel = canvas.getByText("Navigation").parentElement as HTMLElement;
    const style = getComputedStyle(panel);
    // side="left" flips the docking: a right border, no left border.
    expect(style.borderRightWidth).toBe("1px");
    expect(style.borderLeftWidth).toBe("0px");
  },
};
