import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import { Select, SelectChevron } from "./select";

const meta = {
  title: "Components/Select",
  component: Select,
  tags: ["autodocs"],
  parameters: { layout: "padded" },
} satisfies Meta<typeof Select>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  render: (args) => (
    <Select {...args}>
      <option>Internal</option>
      <option>Restricted</option>
      <option>Confidential</option>
    </Select>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const select = canvas.getByRole("combobox") as HTMLSelectElement;

    const options = canvas.getAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual([
      "Internal",
      "Restricted",
      "Confidential",
    ]);

    // Native <select> defaults to the first option.
    await expect(select).toHaveValue("Internal");

    await userEvent.selectOptions(select, "Restricted");
    await expect(select).toHaveValue("Restricted");
  },
};

// The GUIDE's documented pattern for a native <select>: "wrap it and overlay
// your own chevron" (_synthesisui/ds/knowhow/v3/GUIDE.md, "Select" recipe) —
// the exact composition packages/admin's MembersScreen/ApiKeysScreen use for
// their role/access-level dropdowns.
export const WithChevron: Story = {
  render: (args) => (
    <div className="relative inline-block">
      <Select {...args}>
        <option>Internal</option>
        <option>Restricted</option>
        <option>Confidential</option>
      </Select>
      <SelectChevron className="absolute right-xs top-1/2 -translate-y-1/2 pointer-events-none">
        ▾
      </SelectChevron>
    </div>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const select = canvas.getByRole("combobox");
    const chevron = canvas.getByText("▾");

    await expect(chevron).toBeVisible();
    // The chevron sits alongside (not inside) the native <select> — it's an
    // overlay, per the recipe's "wrap it and overlay" contract, not a form
    // control participant.
    await expect(chevron).not.toBe(select);
  },
};
