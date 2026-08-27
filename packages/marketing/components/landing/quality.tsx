import { Button, Heading, Kicker, Text } from "@knowhow/ui";
import { ChecklistItem } from "./checklist-item";

const POINTS = ["Accessibility checked at the source", "Design reviews built into the pipeline", "One source of truth for every team"];

export function Quality() {
  return (
    <section className="ds-l-knowhow-landing-1-0-4">
      <div className="ds-l-knowhow-landing-1-0-4-0 ds-media-slot">{/* image - place your asset (alt: Excellent by default illustration) */}</div>
      <div className="ds-l-knowhow-landing-1-0-4-1">
        <Kicker tone="accent">{"Quality"}</Kicker>
        <Heading as="h2" size="2xl" className="ds-l-knowhow-landing-1-0-4-1-1">{"Excellent by default"}</Heading>
        <Text as="p" className="ds-l-knowhow-landing-1-0-4-1-2">
          {"Every piece ships measured: contrast, hierarchy and consistency are scored before anything reaches production."}
        </Text>
        <div className="ds-l-knowhow-landing-1-0-4-1-3">
          {POINTS.map((point) => (
            <ChecklistItem key={point}>{point}</ChecklistItem>
          ))}
        </div>
        <Button>{"Learn more"}</Button>
      </div>
    </section>
  );
}
