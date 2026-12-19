// Domain error types for indexing/'s write side (docs/plans/plan-phase-2.md).

// Thrown by ReindexDocument on an absent document - distinct from
// DeleteDocument's idempotent no-op: reindex has no already-satisfied goal
// state and no source content to act on (plan-phase-2.md "ReindexDocument",
// seam issue 3).
export class DocumentNotFound extends Error {
  constructor(
    readonly tenantID: string,
    readonly source: string,
    readonly sourceID: string,
  ) {
    super(`No indexed document found for reindex: tenant=${tenantID} source=${source} sourceID=${sourceID}`);
    this.name = "DocumentNotFound";
  }
}

// Thrown when an IndexDocumentInput.assertedAt (or ReindexDocument's stored
// equivalent) does not parse to a valid timestamp. IndexDocument throws this
// before any write (plan-phase-2.md "IndexDocument" throws list; "assertedAt
// parsing" testing requirement) - never a partial write.
export class InvalidAssertedAtError extends Error {
  constructor(readonly value: string) {
    super(`assertedAt is not a valid ISO 8601 timestamp: ${JSON.stringify(value)}`);
    this.name = "InvalidAssertedAtError";
  }
}

// Thrown by VectorStore.search — declared at freeze per the "declare-at-
// freeze, implement later" pattern (plan-seams.md seam C's precedent for
// Enricher's four not-yet-implemented methods), but genuinely not called by
// any Phase-2 use case (VectorStore.search is a Phase-4 read-path concern;
// ports.ts's own comment: "Placeholder shape only - not implemented, not
// called this phase"). A distinct, named, greppable error rather than a
// silent no-op or a fake result.
export class NotImplementedUntilPhase4 extends Error {
  constructor(method: string) {
    super(`indexing/: "${method}" is declared this phase but its implementation ships in Phase 4`);
    this.name = "NotImplementedUntilPhase4";
  }
}


// Thrown by CodeContainerReader.readMetadata when a container HAS documents but a sensitivity is
// missing or not a known level — the caller must fail closed (spec-codebase-conventions.md R29),
// never default to `internal`.
export class ContainerSensitivityUnavailableError extends Error {
  constructor(readonly repo: string, readonly branch: string) {
    super(`indexing/: container ${repo}@${branch} has a document with a missing or unknown sensitivity`);
    this.name = "ContainerSensitivityUnavailableError";
  }
}

// Thrown by CodeContainerReader before any query when a request breaks its bounds.
export class InvalidCodeContainerReadError extends Error {
  constructor(message: string) {
    super(`indexing/: invalid code container read: ${message}`);
    this.name = "InvalidCodeContainerReadError";
  }
}
