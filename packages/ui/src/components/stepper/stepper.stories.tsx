import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import { Stepper, StepperButton, StepperValue } from "./stepper";

const meta = {
  title: "Components/Stepper",
  component: Stepper,
  tags: ["autodocs"],
  parameters: { layout: "centered" },
} satisfies Meta<typeof Stepper>;

export default meta;
type Story = StoryObj<typeof meta>;

// StepperButton is presentation-only in this design system — the recipe
// ships plain <button> elements with no built-in onClick/state wiring (that's
// left to the consumer). There's no increment/decrement side effect to
// observe here, so the play functions assert the specific prop-driven
// output instead: button glyphs, their order around the value, disabled
// state at the bound, and that clicking a plain, unwired button is a safe
// no-op (doesn't throw or change the displayed value).
export const Default: Story = {
  render: () => (
    <Stepper>
      <StepperButton>−</StepperButton>
      <StepperValue>3</StepperValue>
      <StepperButton>+</StepperButton>
    </Stepper>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const buttons = canvas.getAllByRole("button");
    await expect(buttons).toHaveLength(2);
    await expect(buttons[0]).toHaveTextContent("−");
    await expect(buttons[0]).not.toBeDisabled();
    await expect(buttons[1]).toHaveTextContent("+");
    await expect(buttons[1]).not.toBeDisabled();

    const value = canvas.getByText("3");
    const stepperEl = value.parentElement!;
    await expect(stepperEl.children).toHaveLength(3);
    await expect(stepperEl.children[0]).toBe(buttons[0]);
    await expect(stepperEl.children[1]).toBe(value);
    await expect(stepperEl.children[2]).toBe(buttons[1]);

    // No onClick is wired in this story, so clicking must not change the
    // displayed value.
    await userEvent.click(buttons[1]);
    await expect(canvas.getByText("3")).toBeInTheDocument();
  },
};

export const AtLowerBound: Story = {
  render: () => (
    <Stepper>
      <StepperButton disabled>−</StepperButton>
      <StepperValue>0</StepperValue>
      <StepperButton>+</StepperButton>
    </Stepper>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const buttons = canvas.getAllByRole("button");
    // Decrement is disabled at the lower bound; increment stays enabled.
    await expect(buttons[0]).toBeDisabled();
    await expect(buttons[1]).not.toBeDisabled();
    await expect(canvas.getByText("0")).toBeInTheDocument();
  },
};
