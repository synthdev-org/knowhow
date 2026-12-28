// lexlegis law (property) (spec-shared-memory.md R5/R8; LL3): a search cursor is bound to the viewer that minted it.
// Minted for viewer X it decodes only under a context whose viewer is the same resolved viewer (null and absent are the
// same "no viewer"); under any other viewer it is rejected as InvalidCursorError, never accepted, never restarted. A
// cursor with any single character altered is never accepted under a different viewer either.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { computeFilterHash, decodeCursorForContext, encodeCursor, InvalidCursorError } from "../packages/search/src/domain/cursor.ts";
import type { HardFilterContext } from "../packages/search/src/domain/query-context.ts";

const VIEWERS = [undefined, null, "user:a", "user:b", "user:ab", ""] as const;
const TENANT = "11111111-1111-1111-1111-111111111111";
const norm = (v: string | null | undefined): string | null => v ?? null;

const ctx = (viewer: string | null | undefined): Omit<HardFilterContext, "includePastExpired"> => ({
  tenantId: TENANT,
  accessLevel: "internal",
  asOf: "2026-01-01T00:00:00Z",
  includeSuperseded: false,
  includeExpired: false,
  ...(viewer !== undefined ? { viewer } : {}),
});

const mint = (viewer: string | null | undefined): string =>
  encodeCursor(new Array(384).fill(0.25), computeFilterHash({ ...ctx(viewer), includePastExpired: false }), { score: 0.5, ref: { type: "chunk", id: "c1" } });

const accepted = (cursor: string, viewer: string | null | undefined): boolean => {
  try {
    decodeCursorForContext(cursor, ctx(viewer));
    return true;
  } catch (e) {
    if (e instanceof InvalidCursorError) return false;
    throw e;
  }
};

class CursorViewerBindingLaw extends Law {
  given() {}

  override runs() {
    return 200;
  }

  actions() {
    const who = Gen.choice([...VIEWERS]);
    return [
      action("cross", { minter: who, reader: who }, async ({ minter, reader }) => {
        this.last = { minter, reader };
      }),
      action("tamper", { minter: who, reader: who, at: Gen.int(0, 4000), ch: Gen.choice([..."ABCxyz09+/"]) }, async ({ minter, reader, at, ch }) => {
        this.tamper = { minter, reader, at, ch };
      }),
    ];
  }

  last?: { minter: string | null | undefined; reader: string | null | undefined };
  tamper?: { minter: string | null | undefined; reader: string | null | undefined; at: number; ch: string };

  check(c: C) {
    if (this.last) {
      const { minter, reader } = this.last;
      c.verify(accepted(mint(minter), reader) === (norm(minter) === norm(reader)), `cursor minted for ${String(minter)} ${norm(minter) === norm(reader) ? "rejected" : "accepted"} for ${String(reader)}`);
    }
    if (this.tamper) {
      const { minter, reader, at, ch } = this.tamper;
      const good = mint(minter);
      const i = at % good.length;
      const bad = good.slice(0, i) + ch + good.slice(i + 1);
      if (norm(minter) !== norm(reader)) c.verify(!accepted(bad, reader), `tampered cursor from ${String(minter)} accepted for ${String(reader)}`);
    }
  }
}

lawTest(() => new CursorViewerBindingLaw());
