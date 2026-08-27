import { Star } from "lucide-react";
import { Avatar, Card, Text } from "@knowhow/ui";

export function Testimonial() {
  return (
    <section className="ds-l-knowhow-landing-1-0-6">
      <Card>
        <div className="ds-l-knowhow-landing-1-0-6-0-0">
          <div className="ds-l-knowhow-landing-1-0-6-0-0-0">
            {Array.from({ length: 5 }, (_, i) => (
              <Star key={i} size={16} fill="currentColor" />
            ))}
          </div>
          <Text as="p" className="ds-l-knowhow-landing-1-0-6-0-0-1">
            {"“We rebuilt our whole app on this system in a week - every screen came out consistent by default.”"}
          </Text>
          <div className="ds-l-knowhow-landing-1-0-6-0-0-2">
            <Avatar />
            <div className="ds-l-knowhow-landing-1-0-6-0-0-2-1">
              <Text as="strong" className="ds-l-knowhow-landing-1-0-6-0-0-2-1-0">{"Maya Chen"}</Text>
              <Text as="small" className="ds-l-knowhow-landing-1-0-6-0-0-2-1-1">{"Head of Design, Numera"}</Text>
            </div>
          </div>
        </div>
      </Card>
    </section>
  );
}
