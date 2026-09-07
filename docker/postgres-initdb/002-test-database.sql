-- Dedicated database for local integration/e2e/mutation test runs (see
-- tools/assert-safe-test-postgres.ts and justfile's test-integration
-- recipe). Runs once, on first container start, alongside
-- 001-extensions.sql.
--
-- Kept as a SEPARATE DATABASE, not just a differently named schema in the
-- same database, so a test suite's own DROP SCHEMA/TABLE teardown (real
-- migrations + real schema resets, docs/rules/rule-testing.md rule 7) can
-- never reach the real dogfood/dev database's tables — even via a name
-- collision or a bug in a hand-maintained cleanup list. This is the fix for
-- a real incident (2026-09-07): a local integration/mutation test run
-- pointed at the shared dev database dropped indexing/wiki's real schema
-- while leaving their schema_migrations ledger rows in place.
CREATE DATABASE knowhow_test;
\connect knowhow_test
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS age;
