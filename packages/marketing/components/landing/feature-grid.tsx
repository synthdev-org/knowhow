import { BarChart, LayoutDashboard, TrendingUp } from "lucide-react";
import { Heading, Text } from "@knowhow/ui";
import { FeatureCard } from "./feature-card";

const FEATURES = [
  { icon: <TrendingUp size={20} />, title: "Built to scale", description: "Tokens compose into any surface you need." },
  { icon: <BarChart size={20} />, title: "Measured by design", description: "Charts and dashboards inherit the theme for free." },
  { icon: <LayoutDashboard size={20} />, title: "Whole pages, themed", description: "App shells and landings assume your shape instantly." },
];

export function FeatureGrid() {
  return (
    <section className="ds-l-knowhow-landing-1-0-2">
      <div className="ds-l-knowhow-landing-1-0-2-0">
        <Text as="span" className="ds-l-knowhow-landing-1-0-2-0-0">{"Why Acme"}</Text>
        <Heading as="h2" size="2xl" className="ds-l-knowhow-landing-1-0-2-0-1">{"Everything ships on-system"}</Heading>
      </div>
      <div className="ds-l-knowhow-landing-1-0-2-1">
        {FEATURES.map((feature) => (
          <FeatureCard key={feature.title} {...feature} />
        ))}
      </div>
    </section>
  );
}
