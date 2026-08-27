import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import { Field, FieldLabel, FieldHint, FieldError } from "./field";
import { Input } from "../input/input";

const meta = {
  title: "Components/Field",
  component: Field,
  tags: ["autodocs"],
  parameters: { layout: "padded" },
} satisfies Meta<typeof Field>;

export default meta;
type Story = StoryObj<typeof meta>;

// Note: FieldLabel/FieldHint/FieldError are plain <div> parts (not <label>
// with htmlFor, and no aria-describedby wiring to the input) - the component
// doesn't implement that association, so these plays verify rendered content
// and the error/hint mutual-exclusivity per story, not ARIA association.

export const Default: Story = {
  render: () => (
    <Field style={{ maxWidth: "20rem" }}>
      <FieldLabel>Tenant slug</FieldLabel>
      <Input placeholder="acme" />
      <FieldHint>Used in the wiki's subdomain.</FieldHint>
    </Field>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText("Tenant slug")).toBeInTheDocument();
    await expect(canvas.getByText("Used in the wiki's subdomain.")).toBeInTheDocument();
    await expect(
      canvas.queryByText("Slugs can only contain letters, numbers, and hyphens."),
    ).not.toBeInTheDocument();

    const input = canvas.getByPlaceholderText("acme");
    await expect(input).toHaveValue("");
    await userEvent.type(input, "acme-2");
    await expect(input).toHaveValue("acme-2");
  },
};

export const WithError: Story = {
  render: () => (
    <Field style={{ maxWidth: "20rem" }}>
      <FieldLabel>Tenant slug</FieldLabel>
      <Input placeholder="acme" defaultValue="a b" />
      <FieldError>Slugs can only contain letters, numbers, and hyphens.</FieldError>
    </Field>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText("Tenant slug")).toBeInTheDocument();
    await expect(
      canvas.getByText("Slugs can only contain letters, numbers, and hyphens."),
    ).toBeInTheDocument();
    await expect(canvas.queryByText("Used in the wiki's subdomain.")).not.toBeInTheDocument();

    const input = canvas.getByPlaceholderText("acme");
    await expect(input).toHaveValue("a b");
  },
};
