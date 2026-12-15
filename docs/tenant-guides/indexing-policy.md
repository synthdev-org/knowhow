# Keeping a project's content away from AI models while it is indexed (Indexing policy)

This guide is for a tenant admin. It explains the **Indexing policy** screen in the admin app. Use it
when you want one source of content, such as a private code repository, indexed and searchable
without its text being sent to a language model (LLM) **during indexing, in the background jobs and
in AI-generated wiki answers and pages**. The policy covers every model call path that the product
code lists and tests. It is not an absolute promise. Read "What this does not guarantee" below before
you rely on it.

## What it does

A **container** is one source you connect: a code repository, a Confluence space, a Slack channel, a
GitHub repository or a webhook feed. For each container you can switch off LLM enrichment. When it
is off:

- The text of its documents is not sent to a model during indexing (chunk summaries, propositions
  and entity extraction are skipped).
- Its content is left out of the background jobs that summarise your knowledge base (topic
  summaries, community summaries and conflict judging).
- It is still indexed and searchable. Search quality may be a little lower, because the extra
  AI-generated context is missing.
- AI-generated wiki answers ("Ask") and AI-written wiki pages leave its text out of what they send to
  the model. If every source for a question or page is flagged, the wiki says no answer or summary is
  available and you can use search to read the sources. Search results themselves are not affected.
- Static code analysis (reading code structure with a parser) keeps running. It does not use a model.

## What this does not guarantee

A policy covers model calls made while documents are indexed, the background jobs that read
stored content, and the wiki answer and page features. It does **not** promise that a container's
text never reaches a model in any situation. These limits remain:

- **Wiki titles.** Wiki sidebar and page titles for entities and topics can be built from flagged
  content (for example a code symbol name). Readers who may see that content can still see those
  titles. They are never sent to a model.
- **Text already exported or generated.** A wiki page already exported to Confluence stays there.
  Export it again after you change the policy.
- **Data made before you set the policy.** Turning a policy off stops future model calls. It does
  not delete summaries, propositions or entities that were already created. Run a full re-sync.
- **Older documents and entities.** Documents indexed before policies existed cannot be matched to a
  container until it is re-synced. Entities indexed before migration 0024 can still appear in
  community summaries until the container is re-synced. Changing the tenant default does cover
  older documents.
- **A policy store problem.** If the policy cannot be read, the document is indexed without the
  model (it fails closed). The next ingest repairs it.
- **A wrong key.** A key that does not match exactly falls back to the tenant default. Set the tenant
  default to off if a missed container would be a problem.
- **Older software.** A rollback to a version before this feature ignores every policy.
- **The provider.** Which model provider you use is a separate setting. A local provider keeps the
  text on your own hardware. A hosted one does not.

## Recommended workflow (set it before the first sync)

1. Open **Indexing policy** in the admin app.
2. Set the **tenant default** to **off** if your goal is to keep private code away from indexing-time
   model calls.
   This is the only setting that also protects a container whose key you mistyped or that has not
   been seen yet. Turn LLM enrichment **on** for individual containers that should have it.
3. Add a row: choose the source (for example `code`), type the container key, and switch LLM
   enrichment off.
4. Only then add or sync the container.

If the container was already indexed before you set the policy, run a **full re-sync** afterwards.
Turning a policy off stops future model calls. It does not delete summaries, propositions or
entities that were already created.

## The container key must match exactly

The key is compared character for character: case matters and only leading and trailing spaces are
ignored. There is no prefix or fuzzy matching. Use the container `key` from your connector
configuration; for a webhook container use its container ID.

The screen helps you check this:

- The key field suggests keys of containers it has already seen.
- Each row shows how many documents matched. A warning, "No documents matched. Check the container key.", means nothing has
  been indexed under that exact key yet. Check for a typo, or ignore it if the container is new.

## Reading the screen

- **Tenant default:** applies to every container without its own row.
- **Per-container row:** LLM enrichment (master), plus propositions (Layer 2) and entity graph
  (Layer 4). The last two are disabled when the master switch is off. A row can leave any switch on
  "inherit".
- Propositions and entity graph are three-way choices: **Inherit**, **On**, **Off**. Inherit follows
  the tenant/source default and is never shown as Off.
- After every save the screen reloads the list and counts, so match counts and warnings are current.
- **Older-documents notice:** some documents were indexed before policies existed. They cannot be
  matched to a container until it is re-synced.
- After a save, already-indexed documents of that container are re-marked in batches while the
  request runs, for up to about 8 seconds when you turn LLM enrichment **on**. Turning it **off** is
  applied in one step instead, so on a very large container the save can take longer. New documents are protected immediately. If the time runs
  out on a very large container, the screen shows "Re-stamping is incomplete: save again to
  continue". Save the same policy again to carry on where it stopped.
- A save changes only the switches you touched. A switch you did not touch keeps its saved value.
  Setting every switch of a row back to "inherit" removes the row.
- Members see the screen read-only. Only admins can change it.

## Things to know

- Changing the tenant default re-marks, in batches (same time limit, same "save again" rule), every already-indexed
  document that has no policy of its own. This includes older documents that cannot be matched to a
  container: with the default off, they are treated as off too. Containers with their own policy
  are not touched. Summaries already derived stay until the container is re-synced.
- When a change turns documents on or off, those documents are indexed again on their next sync, so
  they pick up the new setting. A document is never switched **on** by a sync that does not carry its
  container key; such a sync can only switch it off.
- Spaces around a container key are ignored (` foo ` is the same as `foo`).
- Each organisation can have at most 1000 container policies. Changing an existing one is always allowed.
- If the system cannot read your policy while indexing, it indexes that document **without** the
  model (it fails closed) and corrects it on the next ingest.
- Your operator should pause connectors during an upgrade or rollback of knowhow. An older version
  ignores these settings.
- Policy changes are written to the server log (who, what, before and after). There is no audit
  screen.
- The model provider you choose for the deployment is a separate setting and is not covered here.
