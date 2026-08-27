import type { Preview } from "@storybook/react-vite";
import React from "react";
import "../src/styles.css";

// tokens.css scopes every --ds-* variable and .ds-* class under
// [data-ds="knowhow"], with [data-scheme="light"] [data-ds="knowhow"] as the
// light-mode override (dark is the default with no data-scheme attribute at
// all) — see _synthesisui/ds/knowhow/v3/tokens.css. This decorator recreates
// that scope around every story and exposes the scheme as a toolbar control,
// matching how a real consumer would wrap data-ds="knowhow" around its root
// layout (per _synthesisui/ds/knowhow/v3/GUIDE.md).
const preview: Preview = {
  globalTypes: {
    scheme: {
      description: "SynthesisUI color scheme",
      toolbar: {
        title: "Scheme",
        icon: "circlehollow",
        items: [
          { value: "dark", icon: "circle", title: "Dark (default)" },
          { value: "light", icon: "circlehollow", title: "Light" },
        ],
        dynamicTitle: true,
      },
    },
  },
  initialGlobals: {
    scheme: "dark",
  },
  decorators: [
    (Story, context) => {
      const scheme = context.globals.scheme === "light" ? "light" : undefined;
      return (
        <div data-ds="knowhow" data-scheme={scheme} style={{ padding: "1.5rem" }}>
          <Story />
        </div>
      );
    },
  ],
  parameters: {
    controls: {
      matchers: {
        color: /(background|color)$/i,
        date: /Date$/i,
      },
    },
  },
};

export default preview;
