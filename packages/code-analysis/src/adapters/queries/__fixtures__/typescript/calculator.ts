// Fixture: a top-level function, a class with a method, a same-file call from one declared
// symbol to another (Calculator.add -> double), and an import statement with a default and a
// named+aliased specifier. Used by typescript.test.ts to assert exact query captures.

import { helperUtil as hu } from "./utils";
import DefaultThing from "./default-thing";

export function double(x: number): number {
  return x * 2;
}

export class Calculator {
  base: number;

  constructor(base: number) {
    this.base = base;
  }

  add(x: number): number {
    return this.base + double(x);
  }
}
