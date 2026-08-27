import type { StorybookConfig } from "@storybook/react-vite";

const config: StorybookConfig = {
  stories: ["../src/**/*.stories.@(ts|tsx)"],
  // Storybook 10 folds essentials (controls, actions, viewport, backgrounds,
  // docs, etc.) into core — @storybook/addon-essentials is an 8.x-only
  // package and conflicts with a 10.x storybook install, so only a11y is
  // added explicitly here.
  addons: ["@storybook/addon-a11y", "@storybook/addon-vitest"],
  framework: {
    name: "@storybook/react-vite",
    options: {},
  },
  async viteFinal(viteConfig) {
    const { default: tailwindcss } = await import("@tailwindcss/vite");
    viteConfig.plugins = [...(viteConfig.plugins ?? []), tailwindcss()];
    return viteConfig;
  },
};

export default config;

// componentsDir in ../../../_synthesisui/config.json points here, so every
// `synthesisui component knowhow <name>` run lands its .tsx directly under
// ../src/components/<name>/ where the stories glob above already picks it up.
