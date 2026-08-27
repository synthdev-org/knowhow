import { Check } from "lucide-react";
import { Text } from "@knowhow/ui";

export function ChecklistItem({ children }: { children: string }) {
  return (
    <div className="ds-l-knowhow-landing-1-0-3-0-3-0">
      <Check size={16} />
      <Text as="span" className="ds-l-knowhow-landing-1-0-3-0-3-0-1">{children}</Text>
    </div>
  );
}
