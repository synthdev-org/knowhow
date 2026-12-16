import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { App } from "./App";
import "./styles.css";

// data-ds="knowhow" scopes the SynthesisUI tokens/recipes to this subtree
// (see CLAUDE.md's "Design Systems" section and the marketing site's (now its own repo) own
// root layout for the same convention). ./styles.css wires the actual
// Tailwind + tokens.css/theme.css chain; index.html loads the DS's three
// font families (Space Grotesk/Inter/JetBrains Mono) so the utilities
// this pulls in render with the real typographic identity, not a fallback.
const rootElement = document.getElementById("root");
if (!rootElement) {
  throw new Error("admin: #root element not found");
}

createRoot(rootElement).render(
  <StrictMode>
    <div data-ds="knowhow">
      <App />
    </div>
  </StrictMode>,
);
