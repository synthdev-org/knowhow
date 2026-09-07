# Testing Rules

Normative. Follow unless a rule conflicts with an explicit user instruction — then ask.

## The pyramid is mandatory

Every feature's test coverage must follow the testing pyramid shape:

```
        /\
       /  \      E2E — few
      /----\
     /      \    Integration — some
    /--------\
   /          \  Unit — many
  /------------\
```

- **Unit tests are the default and the majority.** Test domain logic, use
  cases, and pure functions in isolation, with ports faked/mocked at the
  boundary (see [[architecture]]).
- **Integration tests are few and targeted.** One per adapter (real DB, real
  queue, real HTTP client against a contract) to prove the adapter honors its
  port. Do not re-test business logic here — that's already covered by unit
  tests.
- **E2E tests are fewest.** Cover only critical user-facing paths end-to-end.
  Never use E2E to compensate for missing unit coverage.
- If a change adds tests at only one level, or adds more integration/E2E
  tests than unit tests for the same change, that is a pyramid violation —
  fix the ratio, not just the count.

## Core rules

1. **New logic requires a unit test in the same change.** No exceptions for
   "small" functions with a branch or invariant.
2. **Test behavior, not implementation.** Assert on inputs/outputs and
   observable state, not internal call sequences, private fields, or mock
   call counts unless the interaction itself is the contract.
3. **One logical assertion focus per test.** Name tests after the behavior
   under test, not the method under test (`RejectsExpiredToken`, not
   `TestValidate2`).
4. **Fakes/mocks only at ports.** Never mock a type you own outright inside
   the same module — refactor instead so the boundary is testable.
5. **No flaky tolerance.** A flaky test is a bug. Fix or delete it; do not
   retry-loop or skip it silently.
6. **No sleep-based waits.** Use deterministic synchronization (channels,
   fake clocks, polling with timeout) instead of fixed sleeps.
7. **Integration tests must use real dependencies** (real DB/broker via
   container, not a mock) — that's what distinguishes them from unit tests.
   If nothing real is involved, it's a unit test, not integration.
8. **E2E tests only exercise public entry points** (API, CLI, UI) — never
   reach into internals to set up state.
9. **Coverage of edge cases lives in unit tests.** Error paths, boundary
   values, and invalid input belong at the cheapest layer that can exercise
   them.
10. **Integration/E2E/mutation tests must run against a dedicated test
    database, never one also used by a running dev/dogfood/production
    stack.** These suites run real migrations and real schema-reset
    teardown (rule 7) — pointing them at shared data is how a test run
    destroys real data, not a hypothetical (2026-09-07: a local test/
    mutation-testing run against the shared dev database dropped two
    modules' real schema while leaving their migration ledger rows in
    place). The isolation must be enforced in code (see
    `tools/assert-safe-test-postgres.ts`, wired into
    `vitest.integration.config.ts`/`vitest.mutation.config.ts`), not left to
    every future invocation remembering to pass the right env var.

## Red flags — stop and reconsider

- A PR/change with only E2E or only integration tests and no unit tests.
- Unit tests that mock so much they no longer exercise real logic.
- Integration tests duplicating unit-test assertions instead of verifying
  wiring.
- Test suite runtime dominated by E2E/integration when the pyramid says it
  should be dominated by unit tests.
- Assertions on mock call counts/order where the actual interaction isn't the
  behavior being specified.
