import { Text } from "@knowhow/ui";

const LOGO_ALTS = ["Customer logo 1", "Customer logo 2", "Customer logo 3", "Customer logo 4", "Customer logo 5"];

export function LogoStrip() {
  return (
    <section className="ds-l-knowhow-landing-1-0-1">
      <Text as="small" className="ds-l-knowhow-landing-1-0-1-0">{"Trusted by product teams everywhere"}</Text>
      <div className="ds-l-knowhow-landing-1-0-1-1">
        {LOGO_ALTS.map((alt) => (
          <div key={alt} className="ds-l-knowhow-landing-1-0-1-1-0 ds-media-slot">
            {/* image - place your asset (alt: {alt}) */}
          </div>
        ))}
      </div>
    </section>
  );
}
