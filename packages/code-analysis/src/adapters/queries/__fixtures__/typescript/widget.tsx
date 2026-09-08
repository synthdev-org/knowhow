// Fixture: proves DECLARATIONS_QUERY/CALLS_QUERY/IMPORTS_QUERY work unchanged against the TSX
// grammar (JSX syntax mixed in), not just the plain TypeScript grammar.

import React from "react";
import { useState } from "react";

export function Greeting(name: string) {
  const label = formatLabel(name);
  return <span>{label}</span>;
}

function formatLabel(name: string): string {
  return `Hello, ${name}`;
}

export class Widget {
  render(name: string) {
    return <div>{formatLabel(name)}</div>;
  }
}
