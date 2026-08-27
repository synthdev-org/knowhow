import { Button, Navbar, NavbarItem, Text } from "@knowhow/ui";

const LINKS = ["Product", "Pricing", "Docs", "Changelog"];

export function Nav() {
  return (
    <header className="ds-l-knowhow-landing-0">
      <div className="ds-l-knowhow-landing-0-0">
        <div className="ds-l-knowhow-landing-0-0-0" />
        <Text as="strong" className="ds-l-knowhow-landing-0-0-1">{"Acme"}</Text>
      </div>
      <Navbar className="ds-l-knowhow-landing-0-1">
        {LINKS.map((link) => (
          <NavbarItem key={link}>{link}</NavbarItem>
        ))}
      </Navbar>
      <div className="ds-l-knowhow-landing-0-2">
        <Button>{"Sign in"}</Button>
        <Button intent="primary">{"Get started"}</Button>
      </div>
    </header>
  );
}
