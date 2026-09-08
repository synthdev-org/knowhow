// Fixture: interface and type-alias declarations (the two SymbolKinds not covered by
// calculator.ts), plus a namespace import and a multi-specifier import to exercise the imports
// query's remaining capture shapes.

import * as geometry from "./geometry";
import { PI, TAU as tau } from "./constants";

export interface Shape {
  area(): number;
}

export type Point = { x: number; y: number };

export function circleArea(radius: number): number {
  return geometry.circle(radius, PI);
}
