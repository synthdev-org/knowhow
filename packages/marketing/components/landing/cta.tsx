import { Button, Heading, Text } from "@knowhow/ui";

export function Cta() {
  return (
    <section className="ds-l-knowhow-landing-1-0-7">
      <Heading as="h2" size="2xl" className="ds-l-knowhow-landing-1-0-7-0">{"Start building today"}</Heading>
      <Text as="p" className="ds-l-knowhow-landing-1-0-7-1">{"Spin up your system and ship the first page before lunch."}</Text>
      <div className="ds-l-knowhow-landing-1-0-7-2">
        <Button intent="primary">{"Get started"}</Button>
        <Button>{"Talk to us"}</Button>
      </div>
    </section>
  );
}
