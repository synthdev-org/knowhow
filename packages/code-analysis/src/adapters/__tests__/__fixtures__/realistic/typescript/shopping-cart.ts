// A realistic, un-trimmed TypeScript module — not a purpose-built minimal fixture — used only by
// tree-sitter-code-parser.integration.test.ts to prove the real grammar/query pipeline handles
// ordinary, full-shaped source (multiple imports, interfaces, a class with several methods,
// same-file and cross-file calls) rather than the small hand-crafted snippets the unit test
// suite otherwise uses.

import { randomUUID } from "node:crypto";
import { formatCurrency, roundToCents } from "./money";
import type { Product } from "./catalog";

export interface CartLine {
  product: Product;
  quantity: number;
}

export interface CartTotals {
  subtotal: number;
  tax: number;
  total: number;
}

const TAX_RATE = 0.08;

export function calculateSubtotal(lines: CartLine[]): number {
  return lines.reduce((sum, line) => sum + line.product.priceCents * line.quantity, 0);
}

export function calculateTax(subtotalCents: number): number {
  return roundToCents(subtotalCents * TAX_RATE);
}

export function summarizeCart(lines: CartLine[]): CartTotals {
  const subtotal = calculateSubtotal(lines);
  const tax = calculateTax(subtotal);
  return { subtotal, tax, total: subtotal + tax };
}

export class ShoppingCart {
  readonly id: string;
  private lines: CartLine[] = [];

  constructor() {
    this.id = randomUUID();
  }

  addProduct(product: Product, quantity: number): void {
    const existing = this.lines.find((line) => line.product.id === product.id);
    if (existing) {
      existing.quantity += quantity;
      return;
    }
    this.lines.push({ product, quantity });
  }

  removeProduct(productId: string): void {
    this.lines = this.lines.filter((line) => line.product.id !== productId);
  }

  totals(): CartTotals {
    return summarizeCart(this.lines);
  }

  describe(): string {
    const totals = this.totals();
    return `Cart ${this.id}: ${this.lines.length} lines, total ${formatCurrency(totals.total)}`;
  }
}

export function mergeCarts(a: ShoppingCart, b: ShoppingCart): ShoppingCart {
  const merged = new ShoppingCart();
  for (const line of [...a["lines"], ...b["lines"]]) {
    merged.addProduct(line.product, line.quantity);
  }
  return merged;
}
