import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";
import { Card, CardHeader, CardTitle, CardDescription, CardBody, CardFooter } from "./card";
import { Button } from "../button/button";

const meta = {
  title: "Components/Card",
  component: Card,
  tags: ["autodocs"],
  parameters: { layout: "padded" },
  argTypes: {
    padding: { control: "select", options: [undefined, "none"] },
  },
} satisfies Meta<typeof Card>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  render: (args) => (
    <Card {...args} style={{ maxWidth: "24rem" }}>
      <CardHeader>
        <div>
          <CardTitle>Pricing engine</CardTitle>
          <CardDescription>Sourced from Confluence · GitHub</CardDescription>
        </div>
      </CardHeader>
      <CardBody>
        <p>Rendered live from the current knowledge base — nothing here is a pre-built file.</p>
      </CardBody>
      <CardFooter>
        <Button intent="ghost">Cancel</Button>
        <Button intent="primary">View page</Button>
      </CardFooter>
    </Card>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);

    expect(canvas.getByText("Pricing engine")).toBeInTheDocument();
    expect(canvas.getByText("Sourced from Confluence · GitHub")).toBeInTheDocument();
    expect(
      canvas.getByText("Rendered live from the current knowledge base — nothing here is a pre-built file.")
    ).toBeInTheDocument();

    const cancel = canvas.getByRole("button", { name: "Cancel" });
    const viewPage = canvas.getByRole("button", { name: "View page" });
    expect(cancel).toBeInTheDocument();
    expect(viewPage).toBeInTheDocument();

    // Default (no `padding` prop) keeps the card's normal padded layout.
    const card = canvas.getByText("Pricing engine").closest(".rounded-lg");
    expect(card).not.toHaveClass("[padding:0]");
  },
};

export const NoPadding: Story = {
  ...Default,
  args: { padding: "none" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const card = canvas.getByText("Pricing engine").closest(".rounded-lg");
    expect(card).toHaveClass("[padding:0]");
    expect(card).toHaveClass("[gap:0]");
  },
};
