import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = {
  title: "knowhow",
  description: "A knowledge base for AI agents.",
};

// data-ds="knowhow" scopes every --ds-* token and .ds-* class from
// _synthesisui/ds/knowhow/tokens.css to this subtree (see GUIDE.md). No
// data-scheme attribute -> dark is the default; add data-scheme="light" here
// (or on a nested element) to opt a page into the light override.
export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body data-ds="knowhow">{children}</body>
    </html>
  );
}
