// Shared test fakes for wiki/app's use-case unit tests (rule-testing rule 4
// — "fakes/mocks only at ports"). NOT part of the module's public barrel
// (index.ts) — a testing-only helper, imported directly by this package's
// own `*.test.ts` files. Kept as one file rather than duplicated per test
// file because `StructureStore` alone has 15 methods; every use-case test in
// this stage needs a subset of them wired to realistic in-memory behavior
// (not just call-recording stubs), so real cross-tenant leakage or a missed
// idempotency guard would actually show up in a test rather than being
// definitionally impossible against a hollow mock.
//
// Every method is still a `vi.fn()` wrapping real in-memory logic — so a
// test can EITHER assert on the resulting state (`store.pages` are
// intentionally exposed) OR assert on call args/count when the interaction
// itself is the contract (e.g. ApproveStructureChange's same-call FR6/FR13
// guarantee), per rule-testing rule 2.
import { randomUUID } from "node:crypto";
import { vi } from "vitest";

import type {
  ApproveStructureChangeInput,
  CandidateGrouping,
  ListObservationsOpts,
  PageKind,
  PageListFilter,
  PageRecord,
  PageRef,
  PageWrite,
  RedirectRecord,
  RedirectWrite,
  StructureChangeProposalRecord,
  StructureChangeProposalWrite,
  StructureObservationRecord,
  StructureObservationWrite,
  StructureTree,
  TenantConfigRecord,
  TenantConfigStatus,
} from "../domain/dtos.js";
import type { StructureStore } from "../domain/ports.js";
import { pageMatchesRef } from "./page-ref.js";

const NOW = "2026-07-24T00:00:00.000Z";

export interface FakeStructureStoreState {
  tenantConfigs: Map<string, TenantConfigRecord>;
  pages: PageRecord[];
  redirects: RedirectRecord[];
  proposals: StructureChangeProposalRecord[];
  observations: StructureObservationRecord[];
}

export type FakeStructureStore = StructureStore & { state: FakeStructureStoreState };

export function seedTenantConfig(
  state: FakeStructureStoreState,
  tenantId: string,
  overrides: Partial<TenantConfigRecord> = {},
): TenantConfigRecord {
  const record: TenantConfigRecord = {
    tenantId,
    accessLevel: "internal",
    status: "go-live-pending",
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
  state.tenantConfigs.set(tenantId, record);
  return record;
}

export function seedPage(state: FakeStructureStoreState, tenantId: string, overrides: Partial<PageRecord> & { kind: PageKind }): PageRecord {
  const record: PageRecord = {
    id: randomUUID(),
    tenantId,
    slug: overrides.slug ?? `page-${state.pages.length}`,
    title: overrides.title ?? "Untitled",
    memberEntityIds: overrides.memberEntityIds ?? [],
    sidebarPath: overrides.sidebarPath ?? "",
    status: overrides.status ?? "published",
    origin: overrides.origin ?? "reconciled",
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
  state.pages.push(record);
  return record;
}

export function seedObservation(
  state: FakeStructureStoreState,
  tenantId: string,
  overrides: Partial<StructureObservationRecord> & { rerunRef: string },
): StructureObservationRecord {
  const record: StructureObservationRecord = {
    id: randomUUID(),
    tenantId,
    observedAt: NOW,
    groupings: overrides.groupings ?? [],
    signature: overrides.signature ?? { nodes: [] },
    ...overrides,
  };
  state.observations.push(record);
  return record;
}

/** Creates a fresh, empty, stateful fake `StructureStore` that can hold
 * MULTIPLE tenants' data at once (deliberately — this is what lets the
 * tenant-isolation unit case, tenant-isolation.test.ts, prove a use case
 * never leaks a cross-tenant read even though the fake itself has no RLS to
 * fall back on). */
export function createFakeStructureStore(): FakeStructureStore {
  const state: FakeStructureStoreState = {
    tenantConfigs: new Map(),
    pages: [],
    redirects: [],
    proposals: [],
    observations: [],
  };

  function tenantPages(tenantId: string): PageRecord[] {
    return state.pages.filter((page) => page.tenantId === tenantId);
  }

  function applyPageWrite(tenantId: string, write: PageWrite): PageRecord {
    if (write.id !== undefined) {
      const existingIndex = state.pages.findIndex((page) => page.id === write.id && page.tenantId === tenantId);
      if (existingIndex !== -1) {
        const existing = state.pages[existingIndex]!;
        const updated: PageRecord = { ...existing, ...write, id: existing.id, tenantId, updatedAt: NOW };
        state.pages[existingIndex] = updated;
        return updated;
      }
    }
    const created: PageRecord = {
      id: write.id ?? randomUUID(),
      tenantId,
      slug: write.slug,
      title: write.title,
      kind: write.kind,
      memberEntityIds: write.memberEntityIds,
      sidebarPath: write.sidebarPath,
      status: write.status,
      origin: write.origin,
      createdAt: NOW,
      updatedAt: NOW,
    };
    state.pages.push(created);
    return created;
  }

  const store: FakeStructureStore = {
    state,

    getTenantConfig: vi.fn(async (tenantId: string): Promise<TenantConfigRecord | null> => {
      return state.tenantConfigs.get(tenantId) ?? null;
    }),

    upsertTenantConfig: vi.fn(async (tenantId: string, accessLevel: string, status: TenantConfigStatus): Promise<TenantConfigRecord> => {
      const existing = state.tenantConfigs.get(tenantId);
      const record: TenantConfigRecord = {
        tenantId,
        accessLevel: accessLevel as TenantConfigRecord["accessLevel"],
        status,
        createdAt: existing?.createdAt ?? NOW,
        updatedAt: NOW,
      };
      state.tenantConfigs.set(tenantId, record);
      return record;
    }),

    activateTenant: vi.fn(async (tenantId: string, frontDoorPage: PageWrite) => {
      const existingConfig = state.tenantConfigs.get(tenantId);
      const existingFrontDoor = tenantPages(tenantId).find((page) => page.kind === "front_door");
      if (existingConfig?.status === "active" && existingFrontDoor) {
        return { tenantConfig: existingConfig, frontDoorPage: existingFrontDoor };
      }
      const tenantConfig: TenantConfigRecord = {
        tenantId,
        accessLevel: existingConfig?.accessLevel ?? "internal",
        status: "active",
        createdAt: existingConfig?.createdAt ?? NOW,
        updatedAt: NOW,
      };
      state.tenantConfigs.set(tenantId, tenantConfig);
      const frontDoor = existingFrontDoor ?? applyPageWrite(tenantId, frontDoorPage);
      return { tenantConfig, frontDoorPage: frontDoor };
    }),

    getPage: vi.fn(async (tenantId: string, ref: PageRef): Promise<PageRecord | null> => {
      return tenantPages(tenantId).find((page) => pageMatchesRef(page, ref)) ?? null;
    }),

    listPages: vi.fn(async (tenantId: string, filter?: PageListFilter): Promise<PageRecord[]> => {
      return tenantPages(tenantId).filter((page) => {
        if (filter?.kind !== undefined && page.kind !== filter.kind) return false;
        if (filter?.status !== undefined && page.status !== filter.status) return false;
        if (filter?.origin !== undefined && page.origin !== filter.origin) return false;
        return true;
      });
    }),

    upsertPage: vi.fn(async (tenantId: string, page: PageWrite): Promise<PageRecord> => {
      return applyPageWrite(tenantId, page);
    }),

    getRedirect: vi.fn(async (tenantId: string, oldSlug: string): Promise<RedirectRecord | null> => {
      return state.redirects.find((redirect) => redirect.tenantId === tenantId && redirect.oldSlug === oldSlug) ?? null;
    }),

    writeRedirect: vi.fn(async (tenantId: string, redirect: RedirectWrite): Promise<RedirectRecord> => {
      const record: RedirectRecord = { id: randomUUID(), tenantId, oldSlug: redirect.oldSlug, newSlug: redirect.newSlug, retiredAt: NOW };
      state.redirects.push(record);
      return record;
    }),

    createProposal: vi.fn(async (tenantId: string, proposal: StructureChangeProposalWrite): Promise<StructureChangeProposalRecord> => {
      const record: StructureChangeProposalRecord = {
        id: randomUUID(),
        tenantId,
        diff: proposal.diff,
        proposedAt: NOW,
        status: "pending",
        reviewedBy: null,
        reviewedAt: null,
      };
      state.proposals.push(record);
      return record;
    }),

    listPendingProposals: vi.fn(async (tenantId: string): Promise<StructureChangeProposalRecord[]> => {
      return state.proposals.filter((proposal) => proposal.tenantId === tenantId && proposal.status === "pending");
    }),

    getProposal: vi.fn(async (tenantId: string, proposalId: string): Promise<StructureChangeProposalRecord | null> => {
      return state.proposals.find((proposal) => proposal.tenantId === tenantId && proposal.id === proposalId) ?? null;
    }),

    approveStructureChange: vi.fn(async (tenantId: string, input: ApproveStructureChangeInput): Promise<StructureChangeProposalRecord> => {
      const index = state.proposals.findIndex((proposal) => proposal.tenantId === tenantId && proposal.id === input.proposalId);
      if (index === -1) {
        throw new Error(`fake StructureStore: no proposal "${input.proposalId}" for tenant "${tenantId}"`);
      }
      // Same call = same "transaction" for this fake's purposes: both
      // writes below happen before this method returns, from one call.
      for (const page of input.pages) {
        applyPageWrite(tenantId, page);
      }
      for (const redirect of input.redirects) {
        state.redirects.push({ id: randomUUID(), tenantId, oldSlug: redirect.oldSlug, newSlug: redirect.newSlug, retiredAt: NOW });
      }
      for (const retiredPageId of input.retiredPageIds) {
        const retiredIndex = state.pages.findIndex((page) => page.id === retiredPageId && page.tenantId === tenantId);
        if (retiredIndex !== -1) {
          state.pages.splice(retiredIndex, 1);
        }
      }
      const updated: StructureChangeProposalRecord = {
        ...state.proposals[index]!,
        status: "approved",
        reviewedBy: input.reviewedBy,
        reviewedAt: NOW,
      };
      state.proposals[index] = updated;
      return updated;
    }),

    rejectStructureChange: vi.fn(async (tenantId: string, proposalId: string, reviewedBy: string): Promise<StructureChangeProposalRecord> => {
      const index = state.proposals.findIndex((proposal) => proposal.tenantId === tenantId && proposal.id === proposalId);
      if (index === -1) {
        throw new Error(`fake StructureStore: no proposal "${proposalId}" for tenant "${tenantId}"`);
      }
      const updated: StructureChangeProposalRecord = { ...state.proposals[index]!, status: "rejected", reviewedBy, reviewedAt: NOW };
      state.proposals[index] = updated;
      return updated;
    }),

    writeObservation: vi.fn(async (tenantId: string, observation: StructureObservationWrite): Promise<StructureObservationRecord> => {
      const existingIndex = state.observations.findIndex((o) => o.tenantId === tenantId && o.rerunRef === observation.rerunRef);
      const record: StructureObservationRecord = {
        id: existingIndex === -1 ? randomUUID() : state.observations[existingIndex]!.id,
        tenantId,
        observedAt: NOW,
        rerunRef: observation.rerunRef,
        groupings: observation.groupings,
        signature: observation.signature,
      };
      if (existingIndex === -1) {
        state.observations.push(record);
      } else {
        state.observations[existingIndex] = record;
      }
      return record;
    }),

    listObservations: vi.fn(async (tenantId: string, opts?: ListObservationsOpts): Promise<StructureObservationRecord[]> => {
      const all = state.observations
        .filter((o) => o.tenantId === tenantId)
        .slice()
        .sort((a, b) => b.observedAt.localeCompare(a.observedAt));
      return opts?.limit !== undefined ? all.slice(0, opts.limit) : all;
    }),
  };

  return store;
}

export function fakeCandidateGrouping(candidateId: string, memberEntityIds: string[]): CandidateGrouping {
  return { candidateId, memberEntityIds };
}

export function emptySignature(): StructureTree {
  return { nodes: [] };
}
