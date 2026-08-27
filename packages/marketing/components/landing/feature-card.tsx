import type { ReactNode } from "react";
import { Card, Text } from "@knowhow/ui";

interface FeatureCardProps {
  icon: ReactNode;
  title: string;
  description: string;
}

export function FeatureCard({ icon, title, description }: FeatureCardProps) {
  return (
    <Card>
      <div className="ds-l-knowhow-landing-1-0-2-1-0-0">
        {icon}
        <h3 className="ds-l-knowhow-landing-1-0-2-1-0-0-1">{title}</h3>
        <Text as="p" className="ds-l-knowhow-landing-1-0-2-1-0-0-2">{description}</Text>
      </div>
    </Card>
  );
}
