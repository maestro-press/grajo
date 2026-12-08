# crow.db corruption recovery

`crow.db` has corrupted twice the same way (2026-06-14, 2026-07-02): the
`cross_host_calls` federation-audit table is an unbounded, append-only,
high-write table, and a crash mid-write orphaned pages and spammed tens of
thousands of `disk image is malformed` errors while federation degraded
silently. Three hardening layers now exist; this doc covers the third — the
one-command recovery — and points at the other two.

## One command: `npm run recover-db`

Rebuilds a corrupt `crow.db` **offline** into a fresh, integrity-checked file,
salvaging every readable base table.

```bash
# Stop everything that opens crow.db FIRST (gateway + pi-bots + any same-host
# instances), then:
npm run recover-db -- --dry-run          # rehearse: build + verify, never swap
npm run recover-db -- --yes              # do it against the DEFAULT database
npm run recover-db -- --db <path>        # do it against a database you named
```

Flags:

| Flag | Meaning |
|---|---|
| `--db <path>` | DB to recover (default: this instance's `crow.db`, resolved like the gateway does: `CROW_DB_PATH`, else `CROW_DATA_DIR`, else `<CROW_HOME>/data`. Run it with the same environment as the instance you are recovering). An explicit `--db` never needs `--yes`. |
| `--yes` | Confirm the **default** target. Required for a run that has **no `--db` and is not a `--dry-run`**: the tool refuses (non-zero exit, nothing touched) without it. |
| `--dry-run` | Do everything **except** the swap. Leaves the rebuilt temp DB in place for inspection and never touches the original. Never needs `--yes`. |
| `--force` | Bypass the liveness gate (you assert the gateway/pi-bots are stopped, **and** that you accept the open-handle check may not have run). |

### Which database it recovers

Before anything else the tool prints the resolved path **and the source that
decided it** — `the --db argument`, `CROW_DB_PATH`, `CROW_DATA_DIR`, `CROW_HOME`
(a non-default instance: `<CROW_HOME>/data/crow.db`) or `the built-in default`
(`~/.crow/data/crow.db` when that directory exists, else the checkout's
`./data/crow.db`). The answer comes from `servers/db.js` `resolveDbPath()`, and
when the mirror it prints ever disagrees with the path the resolver returned it
falls back to naming the environment variables that are set.

A **live** run with no `--db` therefore needs `--yes`: the default target is
this instance's own database, and a recovery must never install a rebuilt file
over one the operator did not mean. A `--dry-run` or an explicit `--db` never
asks.

### What it does

1. **Liveness gate** — refuses to run if `crow.db`, `crow.db-wal`, or
   `crow.db-shm` have any open file handles (`lsof`/`fuser`). A TCP port check
   is *not* enough: pi-bots `bot_jobs` IPC, the WAL keeper, and other same-host
   gateway instances all open `crow.db`. Override with `--force`.
   The gate **fails closed**: if neither `lsof` nor `fuser` could actually be
   executed, nothing proves the database is closed, so the tool refuses (a run
   that "checked" nothing never prints "no open handles"). An "executed" means
   the tool ran and exited 0 or 1; a missing binary, a signal or any other exit
   status (2 = usage/permission error) counts as **not checked**, and the next
   tool is tried. Install `lsof` (or
   `psmisc`, which ships `fuser`) and re-run — or pass `--force` once the
   gateway and the bots are stopped, which logs that the check was skipped.
   Run it **as the gateway's user** (or root): a non-root `lsof`/`fuser` cannot
   see another user's open files, so as an unrelated user the gate sees nothing
   and reads as clean while the gateway still holds the file.
   A sidecar that is not a plain file (`crow.db-wal` renamed into a directory,
   say) is refused before anything is touched: it cannot be backed up or moved
   aside, and it is not something SQLite wrote.
2. **Backup** — copies the corrupt DB (+ `-wal`/`-shm`) to `<db>.CORRUPT-<ts>`.
3. **Fresh schema** — runs the in-repo `scripts/init-db.js` into a temp file.
4. **Salvage** — `ATTACH`es the corrupt backup and `INSERT OR REPLACE`-copies
   every readable base table (shared columns only, so schema drift is
   survivable). FTS virtual tables are rebuilt via
   `INSERT INTO fts(fts) VALUES('rebuild')`.
   - **`crow_instances` is preserved** whenever it is readable — it is the
     peer-auth trust anchor (`validateInstanceToken` selects by
     `auth_token_hash`), so dropping it blacks out *all* federation until every
     peer re-enrolls. It is skipped **only** if its per-table `SELECT` throws a
     malformed error.
   - `cross_host_calls` (expendable audit) and `mcp_sessions` (ephemeral) are
     always dropped.
5. **MCP token re-inject** — re-writes the keyed verifier of
   `CROW_LOCAL_MCP_TOKEN` so headless MCP clients keep working, and validates
   it before allowing the swap. The token comes from the environment, else
   `<CROW_HOME>/.env`, else — **only for the default `CROW_HOME`** — the
   checkout's `.env`. A co-hosted instance (its own `CROW_HOME`) whose only
   token is the shared checkout `.env` is **refused before anything is
   touched**: that file belongs to the default instance, and writing its token
   here would hand this instance the other instance's credential. Set this
   instance's `CROW_LOCAL_MCP_TOKEN` and re-run.
6. **Two swap gates** — the rebuilt DB is installed **only if**:
   - `PRAGMA integrity_check` returns `ok`, **and**
   - every readable source table's row count exactly matches the copied count
     (a partially-readable source can't yield an "ok" but lossy DB).
   Any shortfall prints a loud diff and **aborts without swapping**; the
   rejected rebuild is left on disk for inspection. A **COPY-FAIL on a readable
   table** (its `count(*)` succeeds but a full row read throws `SQLITE_CORRUPT`
   on a corrupt leaf/overflow page — the classic partial-corruption case) also
   aborts, since `integrity_check` on the fresh target would otherwise pass on a
   table that is simply missing its rows.
7. **Swap** — moves the old `-wal`/`-shm` **aside first**
   (`<db>-wal.pre-swap-<ts>`, `<db>-shm.pre-swap-<ts>`), then atomically renames
   the rebuilt file over `<db>`. The order matters: a `-wal` left beside the
   destination would be replayed against the fresh file, a generation it never
   belonged to. A sidecar that cannot be moved aside **aborts the swap there** —
   before the rename, never with the error swallowed — so the original database
   stays exactly where it was; a swap that fails also removes this run's temp
   artifacts (the rebuilt temp directory, and the same-directory staging file on
   a cross-filesystem install) and logs what it removed. Prints a runbook, every
   row count, the moved-aside sidecars, and — if `crow_instances` had to be
   dropped — a **loud "federation peers must re-enroll"** warning.

### When it refuses to swap

Some refusals happen **before anything is touched** (no backup, no rebuild):

- a **live run with no `--db` and no `--yes`** — the default target was not
  confirmed;
- the **open-handle check could not run** (neither `lsof` nor `fuser` is
  installed) and `--force` was not given;
- a `-wal`/`-shm` that is **not a plain file** (a directory, a special file).

When the swap gates themselves fail, nothing has been changed either: the
original is untouched, the corrupt copy is at
`<db>.CORRUPT-<ts>`, and the rejected rebuild is left where the output says.
The tool refuses because a table's rows could be **counted but not read** (or a
row count came up short), and it will not install a database that silently
loses rows. That includes `crow_instances`: when its rows are unreadable but an
index still answers `count(*)`, the recovery aborts instead of dropping the
federation trust anchor. There is no flag to skip a table.

1. **Restore a backup first.** Restore this instance's most recent good copy of
   `crow.db` (your backup job's latest file), with the gateway and pi-bots
   stopped. Re-run this tool only if the restored copy is damaged too.
2. **No usable backup:** read the table(s) named in the output. If losing their
   unreadable rows is acceptable, recover by hand from the rejected rebuild:
   it already holds every table that copied cleanly. Copy what you can of the
   named table(s) row by row from the `.CORRUPT-<ts>` file, check
   `PRAGMA integrity_check`, then put the file in place with the gateway
   stopped. If `crow_instances` was the table, every federation peer must
   re-pair afterwards.

### After a real recovery

- Restart the gateway and pi-bots so they reopen the fresh file
  (`sudo systemctl restart crow-gateway` + the pi-bots unit, etc.).
- The corrupt original stays at `<db>.CORRUPT-<ts>`; delete it once you trust
  the recovery.
- If the warning fired, re-pair each federation peer (the home server sync,
  the cloud VM, …) — they will be rejected until they re-enroll.

### A crash between the move-aside and the rename

The swap moves the sidecars aside, then renames the rebuilt file over `<db>`. A
crash (or a power loss) in that window leaves the **old** database in place with
**no `-wal`/`-shm` beside it**, and the moved-aside sidecars sitting next to it
as `<db>-wal.pre-swap-<ts>` / `<db>-shm.pre-swap-<ts>` — and the rebuilt file,
if the rename never ran, still in the temp directory the output named.

Do **not** start the gateway in that state: the old DB would open without its
WAL and silently lose the transactions the WAL held. Rename the sidecars back
first:

```bash
cd "$(dirname <db>)"
mv crow.db-wal.pre-swap-<ts> crow.db-wal
mv crow.db-shm.pre-swap-<ts> crow.db-shm
```

Then re-run the recovery (it will back up, move the sidecars aside again and
swap). If the rename *did* run before the crash, the new DB is in place with
no sidecars — that is the finished state, and only the pre-swap leftovers need
deleting once you trust the result.

## The other two hardening layers

Recovery is the *last* resort. The root cause and the silent-failure mode are
addressed upstream:

- **Bounded retention + checkpoint** — `pruneCrossHostAudit` deletes
  `cross_host_calls` rows older than **14 days** (must exceed the 7-day
  `integrationsSignal` reader) and runs `PRAGMA wal_checkpoint(TRUNCATE)`,
  scheduled from `servers/gateway/boot/post-listen.js` (5-min initial delay,
  24h interval). The table now stays tiny — far less corruption surface, fast
  recovery. See `servers/shared/cross-host-audit-retention.js`.
- **Circuit breaker + loud alert** — when `auditCrossHostCall` sees a
  structural error (`malformed` / `not a database` / `disk image` /
  `SQLITE_IOERR`), it trips a per-process breaker that stops feeding the
  corruption and fires a **DB-free** ntfy + email alert (it does *not* route
  through `createNotification`, which would try to write the corrupt DB first).
  Surfaced in the nest as the `federation-audit` health signal. See
  `servers/shared/cross-host-auth.js`.

## The migration guard (A3)

Every production `init-db` run — auto-update after a pull, the gateway boot
gate, `scripts/install.sh` upgrades, and `scripts/crow-update.sh` — goes
through `servers/shared/migration-guard.js` when the run carries migration
risk (a schema-generation crossing, or a pulled change to
`scripts/init-db.js`). The guard:

1. Takes a **pre-migration backup** (incremental SQLite backup, safe on a live
   WAL database) into `<data-dir>/backups/migrations/` (keeps the last 3, plus
   any pinned by a finding for 30 days).
2. Runs init-db, then compares per-table row counts, columns, and schema
   objects against `servers/shared/migration-expectations.js` (the manifest of
   *expected* drops/prunes/moves/rebuilds — kept honest by a static rot-guard
   test).
3. On **high-confidence loss** (an undeclared table vanished, a rebuild lost
   rows/columns, a large unexplained loss): **restores the backup**, keeps the
   damaged file as `crow.db.damaged-<ts>` evidence, writes quarantine markers,
   fires a DB-free ntfy + email alert, and (on the auto-update path) rolls the
   code back and restarts. Anything less certain **fails open**: the migration
   stands, and the same loud alert channel explains what looked suspicious.

**Quarantine:** two marker files with one meaning — this migration damaged
data here, don't re-run it:

- `<repo>/.crow-migration-quarantine.json` (stops every updater sharing the
  checkout, including the manual "Check for updates now" button)
- `<data-dir>/migration-quarantine.json` (makes the boot gate skip init-db —
  the gateway boots on the intact old-schema data; features needing the new
  schema may error until the fix lands)

The quarantine clears itself when a new commit lands on `main` (up to 3
automatic retries per generation crossing). To override manually — after
verifying the verdict was wrong or recovering by hand — delete both marker
files. `node scripts/guarded-init-db.mjs` is the guarded manual entry point;
`npm run init-db` remains the bare, unguarded seam for scratch/dev databases.
