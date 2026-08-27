# 0006. `infra/`: a new top-level directory for host configuration management

## Status

Accepted

## Context

`docs/ops/hosting.md` decides how *we* host knowhow — a resident dogfood instance on a
developer machine and a shared multi-tenant managed SaaS on one VPS — and picks Ansible as
the configuration-management layer owning all host state (Decision 3): Docker Engine
install/config, the compose deploy + systemd unit, ingress (`tailscale serve` vs. Caddy),
and nightly backups. That document is explicit that "a short ADR recording the `infra/`
exception MUST accompany the commit that creates the directory" — this is that ADR.

This repo already has three precedents for a top-level exception to "everything is a
`packages/*` module": `docs/adr/0002` (`packages/marketing`), `docs/adr/0003`
(`packages/ui`), and `docs/adr/0005` (`packages/admin`). `infra/ansible/` is a *different
kind* of exception, not a restatement of those three:

- `packages/marketing`, `packages/ui`, and `packages/admin` are all still TypeScript
  packages living inside `packages/`, still part of the pnpm workspace — they're excluded
  from the backend's build/typecheck/dependency-cruiser scan (their own non-`composite`
  tsconfigs, absent from root `tsconfig.json`'s `references` and
  `.dependency-cruiser.cjs`), but they're the same *shape* of thing as every domain module,
  just presentation-only.
- `infra/ansible/` is not a package at all. It contains no TypeScript, is not part of the
  pnpm workspace, and configures the *hosts* the built application runs on rather than
  shipping code that runs inside it. `CLAUDE.md`'s "root itself does not grow" framing
  (`apps/` for deployables, `packages/` for modules) never anticipated a third top-level
  category for infrastructure-as-code that sits beside both.

What carries over from the three prior ADRs is the *precedent*, not the *packaging shape*:
a documented, deliberate carve-out beats an unexplained exception to the repo's stated
structure. `infra/ansible/` earns the same treatment on the same principle, applied to a
new category of thing.

## Decision

**`infra/` is a new top-level directory, a sibling of `apps/` and `packages/`, holding
configuration-management code — not a `packages/*` module and not an `apps/*`
deployable.**

- Its first (and, for now, only) contents are `infra/ansible/`: one inventory
  (`inventory.yml`, groups `dogfood` and `managed`), one `playbook.yml`, and per-concern
  roles (`docker/`, `knowhow/`, `ingress/`, `backup/`, `hardening/`) — see
  `docs/plans/plan-setup-hosting.md` for the phased build-out and
  `docs/ops/hosting.md` Decision 3 for the architecture this implements.
- It is not added to the pnpm workspace, the root `tsconfig.json`'s `references`, or
  `.dependency-cruiser.cjs` — there is no TypeScript here for those tools to reason about.
  Isolation from the application codebase is structural (it's YAML/Jinja, not JS/TS), the
  same "not lint-enforced because there's nothing for the linter to see" property
  `docs/adr/0003` already established for `packages/ui`.
- `docs/rules/architecture.md`'s module rules (bounded contexts, ports/adapters, one data
  owner per table, ...) do not apply here — those rules govern the *application*'s
  domain/app/adapters split; `infra/` has no domain logic, only declarative host state and
  deploy orchestration. The "Ansible operating conventions" section of
  `docs/plans/plan-setup-hosting.md` (per-task `become`, `no_log: true` on secret-handling
  tasks, scoped deploy credentials) is the equivalent discipline for this directory.
- Every role follows the same secrets-never-committed rule as the rest of this repo's
  conventions: Doppler service tokens, the GHCR PAT, and backup-storage credentials are
  supplied at run time (Ansible Vault or `--extra-vars`), never checked into `infra/`.

## Consequences

- `CLAUDE.md`'s "Project structure" section gains a third top-level entry alongside
  `apps/` and `packages/`. Adding a new host-configuration concern means adding a role
  under `infra/ansible/roles/`, the same "one new thing, one new folder, nothing else
  changes" property `apps/`/`packages/` already have.
- No build/CI change is required by this ADR alone — `infra/` has nothing for the existing
  TypeScript build, typecheck, or dependency-cruiser steps to pick up, so none of them
  need an exclusion rule the way `packages/ui`/`marketing`/`admin` each needed one.
- If configuration management ever grows beyond Ansible (a CI runner replacing the
  developer's machine as control node, for instance — flagged as future follow-up work in
  `docs/plans/plan-setup-hosting.md`'s Assumptions section), it still lives under `infra/`;
  this ADR's boundary is "host configuration lives outside `apps/`/`packages/`," not
  "Ansible specifically."
- This directory is the one place in the repo where root-equivalent credentials
  (Doppler tokens, the GHCR PAT, a production SSH deploy key) are referenced by name in
  checked-in files, even though their values never are — reviewers should hold changes
  here to the same scrutiny as changes to authentication/authorization code, not treat it
  as routine ops boilerplate.
