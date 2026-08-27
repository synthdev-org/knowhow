import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";
import { Breadcrumb, BreadcrumbItem, BreadcrumbSeparator } from "./breadcrumb";

const meta = {
  title: "Components/Breadcrumb",
  component: Breadcrumb,
  tags: ["autodocs"],
  parameters: { layout: "padded" },
} satisfies Meta<typeof Breadcrumb>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  render: () => (
    <Breadcrumb>
      <BreadcrumbItem>Knowledge base</BreadcrumbItem>
      <BreadcrumbSeparator>/</BreadcrumbSeparator>
      <BreadcrumbItem>Engineering</BreadcrumbItem>
      <BreadcrumbSeparator>/</BreadcrumbSeparator>
      <BreadcrumbItem current>Pricing</BreadcrumbItem>
    </Breadcrumb>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);

    const root = canvas.getByText("Knowledge base").parentElement as HTMLElement;
    const kb = canvas.getByText("Knowledge base");
    const engineering = canvas.getByText("Engineering");
    const pricing = canvas.getByText("Pricing");

    // Trail renders in document order: Knowledge base -> Engineering -> Pricing.
    expect(
      kb.compareDocumentPosition(engineering) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(
      engineering.compareDocumentPosition(pricing) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();

    // Only the leaf item is marked current via the "text-foreground" class.
    expect(pricing).toHaveClass("text-foreground");
    expect(kb).not.toHaveClass("text-foreground");
    expect(engineering).not.toHaveClass("text-foreground");

    // Two separators between the three items.
    expect(canvas.getAllByText("/")).toHaveLength(2);
    expect(root).toBe(pricing.parentElement);
  },
};
