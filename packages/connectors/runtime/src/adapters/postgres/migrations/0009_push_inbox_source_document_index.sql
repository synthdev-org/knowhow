-- Serves PgPushInboxStore.deleteOlderForSource (last-event-per-document wins,
-- docs/specs/spec-webhook-connector.md "Last event per source document wins"):
-- "same tenant + container + source + document id, strictly older than this row".
-- Without it the DELETE walks the container's whole backlog evaluating the JSON
-- extraction per row, once per delivered row (quadratic while draining a burst).
-- The indexed expression MUST stay textually identical to DELETE_OLDER_FOR_SOURCE_SQL's
-- (pg-push-inbox-store.ts) COALESCE or the planner cannot use it; the integration
-- test pins that with an EXPLAIN. connector_push_inbox is drained continuously and
-- is small in steady state, so a plain (locking) CREATE INDEX is acceptable here.
CREATE INDEX idx_connector_push_inbox_source_document
  ON connector_push_inbox (
    tenant_id,
    container_ref,
    source,
    (COALESCE(event->'document'->>'sourceId', event->>'sourceId')),
    received_at,
    id
  );
