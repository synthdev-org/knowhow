import { Text } from "@knowhow/ui";

interface FooterColumnProps {
  title: string;
  links: string[];
}

export function FooterColumn({ title, links }: FooterColumnProps) {
  return (
    <div className="ds-l-knowhow-landing-2-0-1">
      <Text as="strong" className="ds-l-knowhow-landing-2-0-1-0">{title}</Text>
      {links.map((link) => (
        <Text as="span" key={link} className="ds-l-knowhow-landing-2-0-1-1">
          {link}
        </Text>
      ))}
    </div>
  );
}
