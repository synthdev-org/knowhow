import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import { Switch, SwitchThumb } from "./switch";

const meta = {
  title: "Components/Switch",
  component: Switch,
  tags: ["autodocs"],
  parameters: { layout: "centered" },
  argTypes: {
    state: { control: "select", options: [undefined, "on"] },
  },
} satisfies Meta<typeof Switch>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Off: Story = {
  render: (args) => (
    <span style={{ position: "relative", display: "inline-flex" }}>
      <Switch {...args} />
      <SwitchThumb style={{ position: "absolute", top: 4, left: 4 }} />
    </span>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const toggle = canvas.getByRole("switch");
    await expect(toggle).not.toBeChecked();

    await userEvent.click(toggle);
    await expect(toggle).toBeChecked();
  },
};

export const On: Story = {
  args: { state: "on" },
  render: (args) => (
    <span style={{ position: "relative", display: "inline-flex" }}>
      <Switch {...args} defaultChecked />
      <SwitchThumb state="on" style={{ position: "absolute", top: 4, left: 4 }} />
    </span>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const toggle = canvas.getByRole("switch");
    await expect(toggle).toBeChecked();

    await userEvent.click(toggle);
    await expect(toggle).not.toBeChecked();
  },
};

export const Disabled: Story = {
  render: () => (
    <span style={{ position: "relative", display: "inline-flex" }}>
      <Switch disabled />
      <SwitchThumb style={{ position: "absolute", top: 4, left: 4 }} />
    </span>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const toggle = canvas.getByRole("switch");
    await expect(toggle).toBeDisabled();
    await expect(toggle).not.toBeChecked();
  },
};
