import type { StructuredLog } from "../../domain/ports.js";

/** One JSON line per event on stdout - the shape the rest of apps/server's operator logs use. */
export class ConsoleStructuredLog implements StructuredLog {
  event(name: string, fields: Record<string, unknown>): void {
    console.log(JSON.stringify({ event: name, ...fields }));
  }
}
