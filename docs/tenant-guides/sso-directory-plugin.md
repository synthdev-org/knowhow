# Directory group mapping (for SSO plugin authors and operators)

Groups, manual membership and the `group` note visibility are part of the open product and always on. Only **mapping a directory
(an IdP group claim, SCIM, LDAP) to groups** is delivered by the enterprise SSO plugin, through one optional port. The open repo ships the
port types (`@knowhow/tier1-ports`, `GroupDirectoryPort`) and a fail-closed default. It contains no IdP integration.

## The port

```ts
interface GroupDirectoryPort {
  listUserGroups(input: { tenantId: string; userId: string; email: string }): Promise<
    | { ok: true; groups: { externalId: string; name: string }[] }
    | { ok: false; reason: "unavailable" }
  >;
}
```

Return it as `directory` on the object `createSsoPlugin` resolves. Nothing else changes: `SSO_PLUGIN_API_VERSION` stays 1 and a plugin
without `directory` keeps working. The loader refuses to boot when `directory` is present but has no `listUserGroups` function.

## Claim-based plugins and `groupsClaim`

A plugin that reads a group claim from the verified ID token needs the claim name per organisation. The config DTOs carry an optional `groupsClaim`
(1-64 characters of `A-Z a-z 0-9 _ . : / -`) that the admin sets through `POST` or `PUT /api/accounts/sso-config`. The host validates and passes it to the plugin and
echoes it on `GET`; the plugin owns what it does with it. A plugin that does not use it can ignore it.

Set the claim up at the identity provider too; none of this is verified against a real provider yet:

- **Okta:** add a groups claim to the authorization server (claim name `groups`, a groups filter). The host asks only for the scopes `openid email`, so check that the claim is sent without the `groups` scope.
- **Keycloak:** add a "Group Membership" mapper to the client with "Add to ID token" on. Turn "Full group path" off if you want plain names.
- **Microsoft Entra:** add a groups claim to the app registration. A user in many groups gets an overage marker instead of the list; a plugin must then answer `unavailable`, so keep users under the limit or filter the claim to assigned groups.
- **Google:** has no groups claim. A claim-based plugin cannot map Google groups.

If the claim is missing, malformed or too large in a token, the plugin answers `unavailable` and the host changes nothing (see the failure table).

## Operator steps (enterprise plugin)

For the `@knowhow/enterprise` plugin, once it is installed and SSO works.

1. Set the claim name for the organisation: `PUT /api/accounts/sso-config` with the full SSO config plus `"groupsClaim": "groups"` (or the name your IdP uses). `PUT` replaces the whole config: leaving `groupsClaim` out clears it, and the plugin then forgets the stored groups.
2. Make the IdP put that claim in the ID token (see the list above). The host asks for the scopes `openid email` only, so some IdPs need the claim attached to the default scopes.
3. Sign in once through SSO. The plugin keeps the claim from that token and the host reads it straight after the sign-in, so a member's groups update on every sign-in, not between sign-ins. A snapshot older than 10 minutes is never served.
4. List the groups (admin groups API or screen): the mapped groups show with source `directory` and are read-only.
5. Check the metrics. Host: `accounts_group_directory_sync_total{outcome}`. Plugin (through the host, prefix `knowhow.sso.plugin.`): `sso_directory_claim`, `sso_directory_snapshot`, `sso_directory_lookup`. A sustained `unavailable` outcome with plugin lookup reason `absent` means the IdP does not emit the claim; `overage` means the IdP cut the list. The counters carry no tenant; the plugin logs one `warn` per tenant and state per hour (`login token has no usable groups claim`, with `tenantId`) to find which tenant to fix.

The plugin refuses to guess: a claim that is absent, not an array of strings, an overage marker, or more than 200 groups after removing duplicates makes the answer `unavailable`. A group id with a control character does the same for everyone in that group. An empty array is a valid answer and removes the member's directory groups.

## What the host does with the answer

The host calls the port once after every successful SSO sign-in, with a 3000 ms budget, then applies the answer itself. The plugin never writes
`accounts` tables.

- **The answer is a full snapshot.** Groups the user holds from the directory and that are missing from the answer are removed. An empty `groups` list removes them all.
- **Matching is by `externalId`** (1-200 characters), never by name. A new `externalId` creates a read-only directory group named `name` (1-80 characters after trimming, no control characters). If another group already holds that name, the entry is ignored (nothing is merged or renamed).
- **Directory groups are read-only to admins.** Rename, delete, add member and remove member answer `directory_readonly`. An admin controls access for a directory member by suspending the member (all memberships go) or by changing the directory.
- **Local memberships are never touched.** The sync reads and writes `source = 'directory'` rows only.
- **Limits.** At most 200 groups per answer; the per-member cap (`MEMORY_MAX_GROUPS_PER_MEMBER`, default 50) counts directory and local groups together, and entries over the cap are ignored.
- **Only an active member of the tenant gets groups.** A suspended or removed user is skipped; a later sync does not bring them back.

## Failure is always fail closed

| The plugin... | The host does |
|---|---|
| throws, rejects, or does not answer in 3000 ms | changes nothing; outcome `error` or `timeout` |
| returns `{ ok: false }` | changes nothing; outcome `unavailable` |
| returns anything malformed (any bad entry, more than 200 groups, a wrong type) | rejects the WHOLE answer; outcome `malformed` |
| returns `{ ok: false }` because the claim is not configured, absent from the token, or an overage marker | changes nothing; outcome `unavailable` (the sign-in still succeeds) |
| is not installed, or has no `directory` | never calls it |

A failed sync never adds a member and never blocks the sign-in. Memberships already held keep working until they go stale.

## Staleness

A directory membership counts only while it was synced less than `KNOWHOW_GROUP_DIRECTORY_MAX_STALENESS_HOURS` ago (default `24`). After that
the viewer lookup ignores the row (it grants nothing, on every surface) until the next successful sync refreshes it. `0` disables expiry, so
a directory row then never goes stale; leave it at the default unless your directory is only reachable at sign-in and members rarely sign in.
There is no cache between the lookup and the database: a removal or a lapse takes effect on the member's next request.
Because the sync runs at sign-in, a member who is removed in the directory and never signs in again keeps access until the staleness limit
ends it. Size the limit to the access you can tolerate.

## Observability

- `accounts_group_directory_sync_total{outcome=synced|unavailable|timeout|malformed|error|skipped_inactive}` (seeded at 0). A sustained `unavailable`, `timeout` or `error` means directory changes are not arriving.
- `accounts_group_directory_last_success_timestamp_seconds` (gauge, process-wide, 0 until the first success). Alert when it falls more than the staleness limit behind, because rows then lapse.
- `accounts_group_changes_total{op=member_add|member_remove, source=directory}` counts the memberships the sync added and removed.

No label carries a tenant, user, group, name or claim. A failure log line names the error only, never group content.
