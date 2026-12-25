/* eslint-disable security-node/detect-unhandled-async-errors -- main() is wrapped in `.catch` at the bottom (exit 1); Codacy cannot see it across the function boundary */
// plan-rag-gaps-2026-12.md Phase 5 "Measure": read-only. Runs the injection detector over a bounded sample of indexed chunks and prints the
// flagged fraction by document source and kind. Never writes, never prints content or refs: counts only. Tenant-scoped through `SET LOCAL
// app.tenant_id` per tenant, like every other tenant-scoped read. Env: POSTGRES_DB, POSTGRES_USER (+ HOST/PORT/PASSWORD); SAMPLE (default 5000).
import pg from "pg";

import { detectInjection } from "../packages/injection-shapes/src/index.ts";

const SAMPLE = Number(process.env.SAMPLE ?? 5000);

async function main(): Promise<void> {
  const pool = new pg.Pool({
    host: process.env.POSTGRES_HOST ?? "localhost",
    port: Number(process.env.POSTGRES_PORT ?? 5432),
    database: process.env.POSTGRES_DB,
    user: process.env.POSTGRES_USER,
    password: process.env.POSTGRES_PASSWORD,
  });
  const stats = new Map<string, { scanned: number; flagged: number; kinds: Map<string, number> }>();
  try {
    const tenants = (await pool.query<{ id: string }>("SELECT id FROM tenancy.tenant")).rows;
    for (const { id } of tenants) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN READ ONLY");
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [id]);
        const rows = (
          await client.query<{ source: string; content: string }>(
            "SELECT d.source, c.content FROM chunks c JOIN documents d ON d.id = c.document_id ORDER BY c.id LIMIT $1",
            [SAMPLE],
          )
        ).rows;
        for (const { source, content } of rows) {
          const s = stats.get(source) ?? { scanned: 0, flagged: 0, kinds: new Map() };
          const verdict = detectInjection(content);
          s.scanned += 1;
          if (verdict.suspected) {
            s.flagged += 1;
            for (const k of verdict.kinds) s.kinds.set(k, (s.kinds.get(k) ?? 0) + 1);
          }
          stats.set(source, s);
        }
        await client.query("ROLLBACK");
      } finally {
        client.release();
      }
    }
  } finally {
    await pool.end();
  }
  for (const [source, s] of [...stats].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    console.log(JSON.stringify({ source, scanned: s.scanned, flagged: s.flagged, fraction: s.scanned === 0 ? 0 : Number((s.flagged / s.scanned).toFixed(4)), kinds: Object.fromEntries(s.kinds) }));
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
