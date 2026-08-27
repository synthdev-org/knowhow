import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import { Modal, ModalOverlay, ModalPanel, ModalHeader, ModalBody, ModalFooter } from "./modal";
import { Heading } from "../heading/heading";
import { Button } from "../button/button";

const meta = {
  title: "Components/Modal",
  component: Modal,
  tags: ["autodocs"],
  parameters: { layout: "fullscreen" },
} satisfies Meta<typeof Modal>;

export default meta;
type Story = StoryObj<typeof meta>;

// Note: Modal/ModalOverlay/ModalPanel are plain, always-rendered divs — no
// open/close state, no createPortal, no role="dialog", no Escape/outside-click
// handling built in (confirmed by reading modal.tsx). There's no disclosure
// behavior to open/close, so this play function verifies the real structural
// output instead: heading/body copy render, and both footer actions are real,
// enabled buttons that can be clicked without error.
export const Default: Story = {
  render: () => (
    <div style={{ position: "relative", minHeight: "24rem" }}>
      <Modal style={{ position: "absolute" }}>
        <ModalOverlay />
        <ModalPanel>
          <ModalHeader>
            <Heading size="lg">Approve structural change?</Heading>
          </ModalHeader>
          <ModalBody>
            This will merge 3 clusters into one page and retire 2 slugs (redirects will be created).
          </ModalBody>
          <ModalFooter>
            <Button intent="ghost">Cancel</Button>
            <Button intent="primary">Approve</Button>
          </ModalFooter>
        </ModalPanel>
      </Modal>
    </div>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);

    expect(canvas.getByText("Approve structural change?")).toBeInTheDocument();
    expect(canvas.getByText(/merge 3 clusters into one page/)).toBeInTheDocument();

    const cancelButton = canvas.getByRole("button", { name: "Cancel" });
    const approveButton = canvas.getByRole("button", { name: "Approve" });
    await expect(cancelButton).toBeEnabled();
    await expect(approveButton).toBeEnabled();

    await userEvent.click(approveButton);
    // Static panel: still rendered after the click since there's no wired
    // close handler.
    expect(canvas.getByText("Approve structural change?")).toBeInTheDocument();
  },
};
