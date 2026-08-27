import { Badge, Button, Heading, Row, Text } from "@knowhow/ui";

export function Hero() {
  return (
    <section className="ds-l-knowhow-landing-1-0-0">
      <div className="ds-l-knowhow-landing-1-0-0-0">
        <Badge>{"New · v2.0"}</Badge>
        <Heading as="h1" size="display">{"Ship a coherent product, faster"}</Heading>
        <Text as="p" className="ds-l-knowhow-landing-1-0-0-0-2">
          {"A complete design system, themed end to end - every token in its place, every screen already wearing your brand."}
        </Text>
        <Row gap="sm" className="flex-wrap">
          <Button intent="primary">{"Get started"}</Button>
          <Button>{"View live demo"}</Button>
        </Row>
        <Text as="small" className="ds-l-knowhow-landing-1-0-0-0-4">{"Free to start · no credit card required"}</Text>
      </div>
      <div className="ds-l-knowhow-landing-1-0-0-1 ds-media-slot">{/* image - place your asset (alt: Product screenshot) */}</div>
    </section>
  );
}
