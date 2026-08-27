import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";
import { Pagination, PaginationItem } from "./pagination";

const meta = {
  title: "Components/Pagination",
  component: Pagination,
  tags: ["autodocs"],
  parameters: { layout: "centered" },
} satisfies Meta<typeof Pagination>;

export default meta;
type Story = StoryObj<typeof meta>;

// Note: PaginationItem is a plain div with no onClick/page-change callback
// wired up (confirmed by reading pagination.tsx — it just forwards HTML
// props, none of which are passed here). There's no click-driven page
// change to assert, so this play function verifies the real prop-driven
// output instead: item order, the aria-disabled prev control, and which
// item carries the "active" page styling.
export const Default: Story = {
  render: () => (
    <Pagination>
      <PaginationItem aria-disabled="true">‹</PaginationItem>
      <PaginationItem>1</PaginationItem>
      <PaginationItem active>2</PaginationItem>
      <PaginationItem>3</PaginationItem>
      <PaginationItem>›</PaginationItem>
    </Pagination>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const prev = canvas.getByText("‹");
    const page1 = canvas.getByText("1");
    const page2 = canvas.getByText("2");
    const page3 = canvas.getByText("3");
    const next = canvas.getByText("›");

    const items = [prev, page1, page2, page3, next];
    for (let i = 0; i < items.length - 1; i++) {
      expect(
        items[i].compareDocumentPosition(items[i + 1]) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    }

    await expect(prev).toHaveAttribute("aria-disabled", "true");

    expect(page2.className).toContain("bg-primary");
    expect(page1.className).not.toContain("bg-primary");
    expect(page3.className).not.toContain("bg-primary");
  },
};
