import { Globe, Mail, Zap } from "lucide-react";
import { Text } from "@knowhow/ui";
import { FooterColumn } from "./footer-column";

const COLUMNS = [
  { title: "Product", links: ["Features", "Pricing", "Changelog"] },
  { title: "Company", links: ["About", "Blog", "Careers"] },
  { title: "Resources", links: ["Docs", "Community", "Support"] },
];

export function Footer() {
  return (
    <footer className="ds-l-knowhow-landing-2">
      <div className="ds-l-knowhow-landing-2-0">
        <div className="ds-l-knowhow-landing-2-0-0">
          <div className="ds-l-knowhow-landing-2-0-0-0">
            <div className="ds-l-knowhow-landing-2-0-0-0-0" />
            <Text as="strong" className="ds-l-knowhow-landing-2-0-0-0-1">{"Acme"}</Text>
          </div>
          <Text as="small" className="ds-l-knowhow-landing-2-0-0-1">{"Design once, ship everywhere."}</Text>
        </div>
        {COLUMNS.map((column) => (
          <FooterColumn key={column.title} {...column} />
        ))}
      </div>
      <div className="ds-l-knowhow-landing-2-1">
        <Text as="small" className="ds-l-knowhow-landing-2-1-0">{"© 2026 Acme Inc."}</Text>
        <div className="ds-l-knowhow-landing-2-1-1">
          <Globe size={18} />
          <Mail size={18} />
          <Zap size={18} />
        </div>
      </div>
    </footer>
  );
}
