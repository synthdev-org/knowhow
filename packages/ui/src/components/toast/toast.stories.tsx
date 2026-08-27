import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";
import { Toast, ToastTitle, ToastDescription } from "./toast";

const meta = {
  title: "Components/Toast",
  component: Toast,
  tags: ["autodocs"],
  parameters: { layout: "centered" },
  argTypes: {
    tone: { control: "select", options: [undefined, "neutral", "success", "warning", "danger", "info"] },
  },
} satisfies Meta<typeof Toast>;

export default meta;
type Story = StoryObj<typeof meta>;

const content = (
  <>
    <ToastTitle>Structural change approved</ToastTitle>
    <ToastDescription>3 pages merged, 2 redirects created.</ToastDescription>
  </>
);

// The Toast component (packages/ui/src/components/toast/toast.tsx) is a plain
// <div> with no createPortal/overlay logic and no dismiss affordance — it's a
// presentational shell composed with ToastTitle/ToastDescription. Assertions
// below verify content + the tone-driven border class, the only observable
// signal for `tone` since the component exposes no ARIA/data attribute for it.
const toneClasses = ["border-success", "border-warning", "border-danger", "border-info"];

export const Default: Story = {
  args: { children: content },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const title = canvas.getByText("Structural change approved");
    const description = canvas.getByText("3 pages merged, 2 redirects created.");
    const toast = title.parentElement as HTMLElement;

    expect(toast).toHaveClass("rounded-md");
    expect(description).toHaveClass("text-muted");
    for (const cls of toneClasses) expect(toast).not.toHaveClass(cls);
  },
};

export const Neutral: Story = {
  args: { tone: "neutral", children: content },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const toast = canvas.getByText("Structural change approved").parentElement as HTMLElement;
    for (const cls of toneClasses) expect(toast).not.toHaveClass(cls);
  },
};

export const Success: Story = {
  args: { tone: "success", children: content },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const toast = canvas.getByText("Structural change approved").parentElement as HTMLElement;
    expect(toast).toHaveClass("border-success");
  },
};

export const Warning: Story = {
  args: { tone: "warning", children: content },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const toast = canvas.getByText("Structural change approved").parentElement as HTMLElement;
    expect(toast).toHaveClass("border-warning");
  },
};

export const Danger: Story = {
  args: { tone: "danger", children: content },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const toast = canvas.getByText("Structural change approved").parentElement as HTMLElement;
    expect(toast).toHaveClass("border-danger");
  },
};

export const Info: Story = {
  args: { tone: "info", children: content },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const toast = canvas.getByText("Structural change approved").parentElement as HTMLElement;
    expect(toast).toHaveClass("border-info");
  },
};
