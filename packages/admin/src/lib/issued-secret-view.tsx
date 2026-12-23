// The shared one-time-secret display (extracted from ApiKeysScreen so the
// Agent keys screen reuses it): a warning, a monospace readout, a copy button
// and "Done". The caller owns the secret in its own local state and the
// focus-trap ref; nothing here stores the secret anywhere.
import { useState, type RefObject } from "react";

import {
  Alert,
  Button,
  Field,
  FieldLabel,
  Heading,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalOverlay,
  ModalPanel,
  Stack,
  Text,
} from "@knowhow/ui";

export interface IssuedSecretViewProps {
  /** Used for the dialog/label element ids and the clipboard error log. */
  idPrefix: string;
  title: string;
  secret: string;
  secretTestId: string;
  panelRef: RefObject<HTMLDivElement | null>;
  onDone: () => void;
}

export function IssuedSecretView({ idPrefix, title, secret, secretTestId, panelRef, onDone }: IssuedSecretViewProps) {
  const [copied, setCopied] = useState(false);

  async function handleCopy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(secret);
      setCopied(true);
    } catch (cause) {
      // eslint-disable-next-line no-console
      console.error(`admin: failed to copy ${idPrefix} to clipboard`, cause);
    }
  }

  return (
    <Modal>
      <ModalOverlay />
      <ModalPanel role="dialog" aria-modal="true" aria-labelledby={`${idPrefix}-title`}>
        <div ref={panelRef}>
          <ModalHeader>
            <Heading size="lg" as="h2" id={`${idPrefix}-title`}>
              {title}
            </Heading>
          </ModalHeader>
          <ModalBody>
            <Stack gap="md">
              <Alert tone="warning" role="alert">
                You will not see this key again after you close this dialog. Copy it now.
              </Alert>
              <Field>
                <FieldLabel id={`${idPrefix}-label`}>Key</FieldLabel>
                <Stack gap="2xs">
                  <Text aria-labelledby={`${idPrefix}-label`} className="font-mono break-all" data-testid={secretTestId}>
                    {secret}
                  </Text>
                  <Button type="button" intent="secondary" onClick={handleCopy}>
                    {copied ? "Copied" : "Copy"}
                  </Button>
                </Stack>
              </Field>
            </Stack>
          </ModalBody>
          <ModalFooter>
            <Button type="button" intent="primary" onClick={onDone}>
              Done
            </Button>
          </ModalFooter>
        </div>
      </ModalPanel>
    </Modal>
  );
}
