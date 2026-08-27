import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";
import { Alert } from "./alert";

const meta = {
  title: "Components/Alert",
  component: Alert,
  tags: ["autodocs"],
  parameters: { layout: "padded" },
  argTypes: {
    tone: {
      control: "select",
      options: ["neutral", "accent", "primary", "success", "warning", "danger", "info"],
    },
  },
} satisfies Meta<typeof Alert>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  args: { children: "This is a neutral inline message." },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const alert = canvas.getByText("This is a neutral inline message.");
    expect(alert).toHaveClass("rounded-md");
    expect(alert).toHaveClass("bg-surface");
  },
};

export const Neutral: Story = {
  args: { tone: "neutral", children: "Neutral alert." },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const alert = canvas.getByText("Neutral alert.");
    expect(alert).toHaveClass("text-foreground");
  },
};

export const Accent: Story = {
  args: { tone: "accent", children: "Accent alert." },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const alert = canvas.getByText("Accent alert.");
    expect(alert).toHaveClass("text-accent");
    expect(alert).toHaveClass("border-accent");
  },
};

export const Primary: Story = {
  args: { tone: "primary", children: "Primary alert." },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const alert = canvas.getByText("Primary alert.");
    expect(alert).toHaveClass("text-primary");
    expect(alert).toHaveClass("border-primary");
  },
};

export const Success: Story = {
  args: { tone: "success", children: "Something succeeded." },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const alert = canvas.getByText("Something succeeded.");
    expect(alert).toHaveClass("text-success");
    expect(alert).toHaveClass("border-success");
  },
};

export const Warning: Story = {
  args: { tone: "warning", children: "Something needs attention." },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const alert = canvas.getByText("Something needs attention.");
    expect(alert).toHaveClass("text-warning");
    expect(alert).toHaveClass("border-warning");
  },
};

export const Danger: Story = {
  args: { tone: "danger", children: "Something went wrong." },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const alert = canvas.getByText("Something went wrong.");
    expect(alert).toHaveClass("text-danger");
    expect(alert).toHaveClass("border-danger");
  },
};

export const Info: Story = {
  args: { tone: "info", children: "For your information." },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const alert = canvas.getByText("For your information.");
    expect(alert).toHaveClass("text-info");
    expect(alert).toHaveClass("border-info");
  },
};
