import { Button, Heading, Text } from "@knowhow/ui";
import { ChecklistItem } from "./checklist-item";

const POINTS = ["Foundations cascade to every surface", "Components stay on-system by construction", "Templates arrive already assembled"];

export function Workflow() {
  return (
    <section className="ds-l-knowhow-landing-1-0-3">
      <div className="ds-l-knowhow-landing-1-0-3-0">
        <Text as="span" className="ds-l-knowhow-landing-1-0-3-0-0">{"Workflow"}</Text>
        <Heading as="h2" size="2xl" className="ds-l-knowhow-landing-1-0-3-0-1">{"From token to shipped page"}</Heading>
        <Text as="p" className="ds-l-knowhow-landing-1-0-3-0-2">
          {"Design once at the foundation and every component, chart and template re-dresses itself - no per-screen rework."}
        </Text>
        <div className="ds-l-knowhow-landing-1-0-3-0-3">
          {POINTS.map((point) => (
            <ChecklistItem key={point}>{point}</ChecklistItem>
          ))}
        </div>
        <Button>{"Learn more"}</Button>
      </div>
      <div className="ds-l-knowhow-landing-1-0-3-1 ds-media-slot">{/* image - place your asset (alt: From token to shipped page illustration) */}</div>
    </section>
  );
}
