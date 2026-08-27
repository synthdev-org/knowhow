import { Stat, StatLabel, StatValue } from "@knowhow/ui";

const STATS = [
  { value: "12k+", label: "teams building on-system" },
  { value: "99.9%", label: "uptime across releases" },
  { value: "4.9/5", label: "average team rating" },
];

export function Stats() {
  return (
    <section className="ds-l-knowhow-landing-1-0-5">
      {STATS.map((stat) => (
        <div key={stat.label} className="ds-l-knowhow-landing-1-0-5-0">
          <Stat>
            <StatValue>{stat.value}</StatValue>
            <StatLabel>{stat.label}</StatLabel>
          </Stat>
        </div>
      ))}
    </section>
  );
}
