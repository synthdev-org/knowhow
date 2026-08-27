// Unit test for the shared Alert+Retry error block (rule-testing rule 1 —
// extracted from five near-identical hand-rolled copies, code-review
// finding).
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { AsyncErrorAlert } from "./AsyncErrorAlert";

describe("AsyncErrorAlert", () => {
  it("renders the label and error message together", () => {
    render(<AsyncErrorAlert label="Cost & volume" error="Network error" onRetry={() => {}} />);

    expect(screen.getByRole("alert")).toHaveTextContent("Cost & volume: unable to load — Network error");
  });

  it("calls onRetry when the Retry button is clicked", async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();
    render(<AsyncErrorAlert label="Usage entries" error="Something went wrong." onRetry={onRetry} />);

    await user.click(screen.getByRole("button", { name: "Retry" }));

    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});
