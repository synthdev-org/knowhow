# Connecting Zapier, Make, or a custom script to knowhow

This guide is for a tenant admin who wants to feed documents into their knowledge base from a
no-code automation tool (Zapier, Make, n8n) or a custom script — anything that can send an HTTP
POST request. It does not require any code change or deploy on knowhow's side.

## What you're setting up

A **webhook container** is a feed: a URL you point your automation at, plus a mapping that tells
knowhow which fields in your tool's JSON payload become the document's title, content, and so on.

## Setup

1. **Create a container.** An admin creates a webhook container specifying:
   - A name (for your own reference).
   - A field mapping — which dot-path in your tool's JSON body holds the document's id, content,
     and (optionally) title, source URL, timestamp, and event type.
   - A format (`markdown`, `plaintext`, or `html`).
   - The knowledge-base tags this feed's documents should carry (scope, trust level, sensitivity).
2. **Issue a token.** A separate step mints the URL's secret token. This token is shown once —
   copy it immediately, since it cannot be retrieved again later (only reissued).
3. **Configure your tool.** Paste the full URL (`https://<your-deployment-host>/webhooks/incoming/<token>`)
   into your tool's own generic "make an HTTP POST" action (Zapier's "Webhooks by Zapier", Make's
   HTTP module, or equivalent), with the body shaped to match the field mapping from step 1.

If your tool's JSON body doesn't match the field mapping exactly, every event will fail with an
error response until the mapping and the JSON body are brought back in agreement — the two are
configured independently and must be kept in sync by whoever set up the automation.

## Sending more than one document at once (batching)

If your tool can send a JSON **array** of items in one request instead of one item per request,
this connector accepts that too — each element is mapped the same way a single-object body would
be, and all of them are added in one call. If any one item in the array fails to map, the whole
request is rejected and nothing from it is added — fix the bad item and resend the whole batch.
There's a limit on how many items one request can contain; a request over that limit is rejected
outright, same as an empty array.

## Verifying requests really came from your tool (HMAC signing)

By default, anyone who has your container's URL (including the secret token in it) can post to
it. If you want an extra layer of protection — proof that a request wasn't merely replayed or
forged by something else that got hold of the URL — you can turn on **signature verification**:

1. When creating or updating the container, supply a **signing secret** (at least 16 characters)
   and the **name of the header** your tool will send the signature in.
2. Configure your tool to compute an HMAC-SHA256 signature over the request and send it in that
   header, in the form `t=<unix-timestamp>,v1=<hex-encoded-signature>` — this is the same scheme
   Stripe webhooks use, so if your tool has a "Stripe-compatible signing" option, it will work
   here unmodified.
3. Once a signing secret is configured, every request must include a valid, recent signature (a
   default 5-minute tolerance for clock drift, adjustable) or it's rejected — signing is
   effectively mandatory for that container from that point on, not just checked when present.

The secret itself is never shown again after you set it — the container's settings only ever
confirm "a signing secret is configured," never the value.

## What gets deleted, and what doesn't

**By default, this connector only removes a document from the knowledge base when your
automation explicitly tells it to.** A feed event is treated as a deletion only when it's tagged
as one (the mapped "event type" field resolves to `delete`).

This means: **if something is removed from your source system but no automation event fires to
tell knowhow about it, that document stays indexed and searchable in the knowledge base
indefinitely.** By default, this connector has no way to compare "everything currently in your
source" against what it's already indexed, the way knowhow's other connectors (Confluence, Slack,
GitHub) do.

If this matters for your use case, you now have a third option beyond the two below:

- Wire your automation to fire an explicit delete event whenever the source item is removed.
- Manually track and remove the document from the knowledge base through your normal support
  channel.
- **Turn on manifest reconciliation** (below) if your tool can periodically enumerate everything
  that should currently exist.

### Manifest reconciliation (opt-in, requires signing)

If your automation tool can periodically produce a complete list of everything that should
currently be live — not just the one item that changed — you can send that list as a **manifest**
and let knowhow figure out what's missing and remove it automatically:

1. **Turn on full-sync mode** on the container. This requires a signing secret to already be
   configured (above) — full-sync mode cannot be enabled without one, since a manifest can delete
   a lot of content in one go, and requiring a signed request raises the bar to at least the same
   level as forging a request, not just possessing the URL.
2. Send a POST with a JSON body shaped `{"full_sync": true, "events": [...]}`, where `events` is
   every item currently live, mapped exactly like a normal batch body. **This list must be
   complete in a single request — it cannot be split across multiple requests or "topped up"
   incrementally.** Sending a smaller `events` list than what's actually live will cause the
   missing items to be removed; sending an empty `events: []` list is valid and means "nothing
   from this feed should be live anymore."
3. There's also a maximum number of items one manifest can declare (separate from, and larger
   than, the plain-batch limit above) — a source with more live items than that cannot use
   full-sync mode as-is and should keep using explicit delete events instead.
4. The response to a manifest POST confirms receipt immediately, but the actual comparison and
   any resulting deletions happen shortly afterward in the background, not instantly — check the
   container's health summary (below) for when the last reconciliation ran and how many documents
   it removed.
5. **A new manifest replaces any not-yet-processed one for the same container** — it does not add
   to it. If you send a manifest, then send another before the first has been processed, only the
   second (newest) one is used.

If you need to turn this off for one container quickly (e.g. during an incident), disabling
full-sync mode on that container takes effect immediately and does not require anything else to
change.

## Checking on a feed

Each webhook container exposes a small health summary: when it last received an event, when it
last successfully delivered one into the knowledge base, its most recent error (if any), and how
many events are currently stuck retrying. If manifest reconciliation is turned on, the same
summary also shows when it last ran, how many documents it removed, its most recent error (if
any), and how many reconciliation attempts are currently stuck retrying. If you're not seeing new
content show up — or documents you expected to be removed are still there — this is the first
place to look.
