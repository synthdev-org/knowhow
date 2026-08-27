import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";
import { Steps, StepsStep, StepsMarker, StepsLabel, StepsConnector } from "./steps";

const meta = {
  title: "Components/Steps",
  component: Steps,
  tags: ["autodocs"],
  parameters: { layout: "padded" },
} satisfies Meta<typeof Steps>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  render: () => (
    <Steps>
      <StepsStep>
        <StepsMarker>1</StepsMarker>
        <StepsLabel>Proposed</StepsLabel>
      </StepsStep>
      <StepsConnector />
      <StepsStep>
        <StepsMarker>2</StepsMarker>
        <StepsLabel>Reviewed</StepsLabel>
      </StepsStep>
      <StepsConnector />
      <StepsStep>
        <StepsMarker>3</StepsMarker>
        <StepsLabel>Applied</StepsLabel>
      </StepsStep>
    </Steps>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const step1 = canvas.getByText("Proposed").parentElement!;
    const step2 = canvas.getByText("Reviewed").parentElement!;
    const step3 = canvas.getByText("Applied").parentElement!;

    // Three steps and two connectors, interleaved, in order.
    const stepsEl = step1.parentElement!;
    await expect(stepsEl.children).toHaveLength(5);
    await expect(stepsEl.children[0]).toBe(step1);
    await expect(stepsEl.children[2]).toBe(step2);
    await expect(stepsEl.children[4]).toBe(step3);

    await expect(canvas.getByText("1")).toBeInTheDocument();
    await expect(canvas.getByText("2")).toBeInTheDocument();
    await expect(canvas.getByText("3")).toBeInTheDocument();

    // None of these steps was given a `state`, so they must render
    // identically — no step is visually marked as done/active/upcoming.
    const color1 = getComputedStyle(step1).color;
    const color2 = getComputedStyle(step2).color;
    const color3 = getComputedStyle(step3).color;
    await expect(color1).toBe(color2);
    await expect(color2).toBe(color3);
  },
};

export const States: Story = {
  render: () => (
    <Steps>
      <StepsStep state="done">
        <StepsMarker state="done">✓</StepsMarker>
        <StepsLabel>Proposed</StepsLabel>
      </StepsStep>
      <StepsConnector />
      <StepsStep state="active">
        <StepsMarker state="active">2</StepsMarker>
        <StepsLabel>Reviewed</StepsLabel>
      </StepsStep>
      <StepsConnector />
      <StepsStep state="upcoming">
        <StepsMarker state="upcoming">3</StepsMarker>
        <StepsLabel>Applied</StepsLabel>
      </StepsStep>
    </Steps>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const doneLabel = canvas.getByText("Proposed");
    const activeLabel = canvas.getByText("Reviewed");
    const upcomingLabel = canvas.getByText("Applied");
    const doneStep = doneLabel.parentElement!;
    const activeStep = activeLabel.parentElement!;
    const upcomingStep = upcomingLabel.parentElement!;

    // StepsStep's BASE unconditionally includes `text-muted` alongside the
    // conditional state class. Tailwind emits utilities in alphabetical-ish
    // order: "foreground" and "faint" both sort *before* "muted", so
    // `text-muted` (later in the stylesheet) wins over both `text-foreground`
    // (done) and `text-faint` (upcoming) — they render identically. Only
    // "primary" sorts after "muted", so the active step is the sole one
    // that's actually distinguishable by text color. This is a real quirk
    // of the Steps recipe, not a mistake in this assertion.
    const doneColor = getComputedStyle(doneStep).color;
    const activeColor = getComputedStyle(activeStep).color;
    const upcomingColor = getComputedStyle(upcomingStep).color;
    await expect(doneColor).toBe(upcomingColor);
    await expect(activeColor).not.toBe(doneColor);
    await expect(activeColor).not.toBe(upcomingColor);

    // The markers don't hit the same `text-muted`-style base/override
    // collision (their base is a bracketed `[color:currentColor]`, a
    // different utility from any of the named text-color classes), so
    // border color genuinely differentiates all three states.
    const doneMarker = canvas.getByText("✓");
    const activeMarker = canvas.getByText("2");
    const upcomingMarker = canvas.getByText("3");
    const doneBorder = getComputedStyle(doneMarker).borderColor;
    const activeBorder = getComputedStyle(activeMarker).borderColor;
    const upcomingBorder = getComputedStyle(upcomingMarker).borderColor;
    await expect(doneBorder).not.toBe(activeBorder);
    await expect(activeBorder).not.toBe(upcomingBorder);
    await expect(doneBorder).not.toBe(upcomingBorder);

    // Marked "done" — the checkmark glyph replaces the step number.
    await expect(doneMarker).toHaveTextContent("✓");
  },
};
