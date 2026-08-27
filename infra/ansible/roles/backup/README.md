# `roles/backup` — nightly Postgres backup + restore runbook

Implements `docs/plans/plan-setup-hosting.md` Phase 7's `roles/backup/` bullet.
Runs only against the `managed` group (wired by `infra/ansible/playbook.yml`
— this role has no internal host guard, that's the play's job).

## What the role does

Every night (`knowhow_backup_cron_hour`/`_minute`, default 03:30 UTC), as
`knowhow_service_user`:

```
docker compose exec -T postgres pg_dump ...   # inside the postgres container
  | age -r <recipient>                         # client-side encrypt, streaming
  | rclone rcat knowhowbackup:<bucket>/<prefix>/knowhow-postgres-<ts>.sql.age
```

then prunes objects under that bucket/prefix older than
`knowhow_backup_retention_days` (default 14) via `rclone delete --min-age`,
then — only if every prior step succeeded — pings
`knowhow_backup_healthcheck_ping_url` (e.g. a healthchecks.io check) as the
dead-man's-switch signal. A failed dump/encrypt/upload/prune step aborts
under `set -euo pipefail` before the ping is ever reached, so a missed or
failed backup surfaces as a monitoring alert instead of silently succeeding.

One dump captures every module's schema — `indexing`, `identity`,
`accounts`, `licensing`, everything else — since it's one modular-monolith
database (`docs/rules/architecture.md`'s data-ownership rules don't change
that at the physical-storage level).

**Nothing is ever written to local disk.** The dump is piped directly
through `age` into `rclone rcat`, which streams straight to the object
store. Even a full filesystem compromise of the backup host after a run
finds no plaintext or ciphertext dump sitting there to steal — the
concrete enforcement point for the plan's "Backup data sensitivity"
security-review item.

## Implementer-discretion calls (this role's, not the plan's)

- **Encryption: `age`, asymmetric/recipient mode**, not `gpg` and not
  relying on the object store's own server-side encryption alone.
  `knowhow_backup_encryption_recipient` is a **public** key (`age1...`) —
  safe to hold on the backup host, since it can only encrypt. The matching
  **private** key must never live on this host or any host that runs this
  role; keep it offline (password manager, hardware token, or a vault
  entirely separate from this Ansible control node) and use it only during
  a restore drill against disposable infrastructure (below).
- **Upload: `rclone`** against a generic S3-compatible endpoint
  (`knowhow_backup_storage_provider: Other` by default), because both
  candidate targets — Backblaze B2 and Cloudflare R2 — speak the S3 API,
  so one script works for either without a rewrite; `knowhow_backup_target`
  is purely a label for log lines, not a behavior switch.
- **Retention: age-based** (`rclone delete --min-age`), not count-based —
  a one-line, inspectable rule, sufficient at one dump/night. See
  `defaults/main.yml` for the full reasoning.
- **Storage credential scope**: the nightly upload alone only needs
  `PutObject`. Because retention pruning is required to live *in this
  script* (not deferred to a bucket lifecycle policy), the credential also
  needs `ListBucket` + `DeleteObject` scoped to the same bucket/prefix — so
  "ideally write-only" lands on **Put + List + Delete, scoped to this
  bucket/prefix, no `GetObject`**: a leaked credential still can't read any
  backup content. Provisioning that scoped credential in B2's/R2's own
  console is a user-action step outside this role's reach.

## Restore drill — read before you ever need this for real

This is documentation the operator runs by hand, not an idempotent Ansible
task — provisioning genuinely throwaway infra isn't something that
belongs baked into the regular playbook run. Exercise it at least once as
part of Phase 7's acceptance criteria, and periodically afterward (a
quarterly cadence is reasonable).

**Golden rule: everything below happens on a disposable target — a
throwaway container or VM you destroy immediately after — never on your
own laptop, never on any host that already holds real tenant data at
rest.** The entire point of the drill is proving the backup restores
cleanly *without* creating a second, unhardened, at-rest copy of every
tenant's data (including `identity`/`accounts` credential-store rows) on
some machine with none of the live system's RLS/tenancy/encryption
guarantees.

### 1. Stand up disposable infra

A fresh VM, or a throwaway container with nothing else on it. Example using
a scratch container as the "disposable machine" (adjust to your actual
throwaway-infra mechanism — a cloud provider's short-lived VM works just as
well):

```sh
docker run --rm -it --name knowhow-restore-drill debian:bookworm-slim bash
```

Everything from here runs *inside* that disposable target.

### 2. Install the tools needed to fetch and decrypt

```sh
apt-get update && apt-get install -y age rclone curl postgresql-client
```

### 3. Configure rclone against the same bucket (read-only credentials are enough for this)

```sh
export RCLONE_CONFIG_KNOWHOWBACKUP_TYPE=s3
export RCLONE_CONFIG_KNOWHOWBACKUP_PROVIDER=Other
export RCLONE_CONFIG_KNOWHOWBACKUP_ENDPOINT="<the same endpoint as knowhow_backup_storage_endpoint>"
export RCLONE_CONFIG_KNOWHOWBACKUP_ACCESS_KEY_ID="<a read-only key — do not reuse the write-scoped backup credential here>"
export RCLONE_CONFIG_KNOWHOWBACKUP_SECRET_ACCESS_KEY="<...>"
```

### 4. Download the newest dump

```sh
rclone lsf "knowhowbackup:<bucket>/<prefix>/" | sort | tail -n1
rclone copy "knowhowbackup:<bucket>/<prefix>/<newest-object-name>" .
```

### 5. Confirm it's genuinely ciphertext at rest (not just TLS-in-transit)

Before decrypting, prove the downloaded object is not readable plaintext:

```sh
file <newest-object-name>          # should report a generic/binary type, not "ASCII text"
head -c 200 <newest-object-name>   # should be unintelligible binary, not SQL
```

An `age`-encrypted file's own header (`age-encryption.org/v1`) is visible in
the raw bytes, but the dump content itself is not — that's the check that
matters.

### 6. Decrypt (private key only ever touches this disposable target)

```sh
age -d -i /path/to/age-private-key.txt <newest-object-name> > restored.sql
```

If you don't have the private key on hand, this is itself a valid (bad)
drill outcome — it means the current process for retrieving it needs
fixing before it's needed for real.

### 7. Restore into a throwaway Postgres — never a shared instance

```sh
docker run --rm -d --name drill-postgres \
  -e POSTGRES_DB=knowhow -e POSTGRES_USER=knowhow -e POSTGRES_PASSWORD=drill \
  -p 127.0.0.1:15432:5432 postgres:16
# wait for it to accept connections, then:
psql -h 127.0.0.1 -p 15432 -U knowhow -d knowhow < restored.sql
```

`pg_dump`'s default output is plain SQL, so `psql` (not `pg_restore`)
is correct here. If the real database uses extensions the plain `postgres:16`
image doesn't have (pgvector, Apache AGE — see the repo's
`docker/postgres.Dockerfile`), build/run that image instead so the restore
doesn't fail on missing extension types.

### 8. Verify

Run a handful of sanity queries against tables you know should have data —
row counts on a few `indexing`/`accounts` tables, or anything that proves
the restore isn't silently empty or truncated. This is the actual proof
the backup is usable, not just that the pipeline "ran."

### 9. Tear down immediately

```sh
docker rm -f drill-postgres
shred -u restored.sql <newest-object-name> 2>/dev/null || rm -f restored.sql <newest-object-name>
exit   # leaving/destroying the disposable container/VM itself
```

Do not leave the disposable target running, and do not copy `restored.sql`
or the downloaded ciphertext anywhere else "just in case" — the drill is
only meaningful if it leaves nothing behind.
