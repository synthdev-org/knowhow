// Landing page composed from packages/marketing/components/landing/ — see
// docs/synthesisui.md for how this was generated (`synthesisui template
// knowhow landing`) and then decomposed into reusable sections + @knowhow/ui
// components. Keep the data-ds + ds-page wrapper (scopes tokens.css).
import "./landing.css";
import { Nav } from "../components/landing/nav";
import { Hero } from "../components/landing/hero";
import { LogoStrip } from "../components/landing/logo-strip";
import { FeatureGrid } from "../components/landing/feature-grid";
import { Workflow } from "../components/landing/workflow";
import { Quality } from "../components/landing/quality";
import { Stats } from "../components/landing/stats";
import { Testimonial } from "../components/landing/testimonial";
import { Cta } from "../components/landing/cta";
import { Footer } from "../components/landing/footer";

export default function LandingPage() {
  return (
    <div data-ds="knowhow" className="ds-page">
      <div className="ds-l-knowhow-landing-r">
        <Nav />
        <div className="ds-l-knowhow-landing-1">
          <main className="ds-l-knowhow-landing-1-0">
            <Hero />
            <LogoStrip />
            <FeatureGrid />
            <Workflow />
            <Quality />
            <Stats />
            <Testimonial />
            <Cta />
          </main>
        </div>
        <Footer />
      </div>
    </div>
  );
}
