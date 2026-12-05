# Retention And Growth Bounds

Every table and file that grows while the app runs is listed here with the thing that limits it. Tune the values that have an environment variable in staging or production when volume size or history requirements differ from the defaults.

| Surface | Limit | Set by | Notes |
|---|---:|---|---|
| Daily DB backups (`backups/lp-YYYY-MM-DD.db`) | 30 files | `BACKUP_RETENTION_DAYS` | One checked copy per day (see below). A backup holds the live data without free pages: 666 MB on a production copy in December 2026, so about 20 GB at 30. Older backups are deleted only after the new one passed its check, together with any `-wal`, `-shm` or `-journal` file beside them. Values are clamped to `1..365`. |
| Unfinished backup files (`backups/.lp-*.tmp`) | None left behind | Snapshot job | A failed backup deletes its temporary file. One left by a killed process is deleted by the next backup once it is an hour old. |
| `lp.db` file | High-water mark | No VACUUM | Deleted rows leave free pages inside the file, and later inserts reuse them, so the file stops growing at its largest size so far: 1.17 GB on production in December 2026. See "Database file size" below. |
| SQLite WAL file | 64 MB after checkpoint | SQLite pragma | `journal_size_limit = 67108864`; large transactions can expand WAL temporarily until checkpoint truncates it. The recompute worker checkpoints after each of its write transactions, and the HTTP thread's connection skips its automatic checkpoints while a recompute runs. |
| `killmails` rows | 90 days | Constant (`killmailRetentionDays`) | The `killmail-retention` job (daily, 04:41 UTC) deletes killmails from before the first day of the 90-day window, in transactions of 1,000 killmails. The fetcher stores about 3,100 kills a day, so the table holds about 280,000 rows (274,270 after the first run on a production copy). `KILLMAILS_WINDOW_DAYS` only narrows what the fetcher reads; it cannot exceed 90. |
| `killmail_items` rows | Same as `killmails` | Deleted with their killmail | About 6.8 rows per killmail: 1.85 million after the first retention run on a production copy. |
| `fits` rows | Fits seen in the last 90 days | Deleted with their last killmail | A fit whose last killmail is deleted is deleted too. `loss_count` stays a lifetime tally while the fit keeps appearing. 99,375 rows after the first retention run on a production copy. |
| `killmail_days` rows | 90 rows | Killmail fetcher | Rows for days before the window are deleted on every fetch. |
| `esi_cache` rows | 20,000 rows | `ESI_CACHE_MAX_ROWS` | Expired rows are removed after every fetcher run; overflow pruning removes rows with the earliest `expires_at`. About 3,150 rows (91 MB) on production in December 2026, most of them market history. The cold run's bulk order pages are not stored (they were about 81 MB per hourly run and never read again), and neither are contract item responses (`store: false`). Per-type order pages are still cached. |
| `esi_expires` rows | About 350 rows | Fetcher cleanup | The ESI `Expires` time of each bulk order page (one row per page), kept so a second cold run inside 5 minutes waits instead of downloading the same pages again. Expired rows are removed after every fetcher run. |
| `contracts` + `contract_items` rows | 90 days after disappearance | Constant | Production held 364,820 contracts and 1.63 million `contract_items` rows on 2026-12-03. Only 39,030 of those contracts (228,900 item rows) were still listed; the rest disappeared within the last 90 days. Contracts gone for more than 90 days are pruned each fetch cycle; `contract_prices` rows go stale for the calc after 30 days and are pruned at 90. |
| `calc` rows | One row per LP offer | Compute | About 31,000 rows. A compute rewrites only the rows whose values changed (20,762 after a typical hot price update on a production copy, none when nothing changed) and deletes the rows of offers that are gone. The former `calc_prev` copy (124 MB, never read) is dropped on the first start of this version, and so are five `calc` indexes no query used (`idx_calc_patient`, `idx_calc_roi`, `idx_calc_days`, `idx_calc_volume`, `idx_calc_computed_at`). |
| Market and SDE tables (`prices`, `prices_book`, `history`, `adjusted_prices`, `types`, `offers`, `corporations`, `npc_agents`, mission tables) | One row set per type, offer or SDE entry | Fetchers and imports | Each fetch or import replaces the rows for what it read; `prices_book` keeps at most 50 orders per type and side. |
| SQLite `response_cache` table | One generation | Internal rebuild | Each compute writes the materialized API responses whose body changed, moves the unchanged ones to the new generation, and deletes keys it no longer builds, so stale responses do not accumulate. |
| Cached SDE archives (`data/sde/*.zip`) | 2 builds | `sde-refresh` | Older build archives are deleted after the daily refresh imports a new build; about 100 MB each. |
| `ResponseCache` list leaderboard (`offers-list`) | 200 entries and 64 MiB | Constant | In-process cache of list and CSV responses; an entry counts its JSON body plus its brotli copy. A 100-row list is 0.27 to 0.68 MB, a 1,000-row list 3.64 MB (production copy, December 2026), so 64 MiB holds about 17 full catalogs; without the byte cap 200 full catalogs were 728 MB. Least recently used entries go first, by count or by bytes; a single response over the cap is served but not kept. `/api/health` reports entries and bytes under `memory_caches`. |
| `ResponseCache` detail responses (`offers-detail`) | 500 entries and 8 MiB | Constant | Offer details are 4 to 44 KB with brotli, so 500 typical ones fit (22 MB at the largest before). |
| `ResponseCache` agents (`agents`) | 64 entries and 32 MiB | Constant | The all-corporations view is about 5.4 MB with brotli; 64 of them were 410 MB. |
| `ResponseCache` trending fits (`fits`) | 64 entries and 8 MiB | Constant | One narrowed window is about 0.44 MB with brotli. |
| `ResponseCache` burners (`burners`) | 1 entry and 1 MiB | Constant | The 84 KB burners guide. All five caches together hold at most 113 MiB, against about 1.19 GB before the byte caps. |
| `fits_trending` rows | 6 rows | Trending fits refresh | One stored `/api/fits/trending` result per window (1, 3, 7, 14, 30 days and all), each about 0.4 MB, rewritten in place by every refresh. |
| Live leaderboard computations | 10 s of HTTP-thread time per client per minute | Constant (`liveComputeMsPerMinute`) | Each list request that misses every cache, and each `/api/corp/:id` that is not a 304, is charged the milliseconds its computation took. A client is admitted while it has time left, so one client can take at most 10 s plus its last computation. The slowest computation measured on a production copy in December 2026, a 1,000-row list with `bpc=all&facility=null-t2&iskBudget=1e12&runs=1000&acc=2`, took up to 1.2 s with the market snapshot built, so about 11.2 s of each minute. A computation that finds the snapshot stale first waits, uncharged, while it is rebuilt in slices off the request path (about 1.1 s), and prices from that build even if a fetcher has written since; before this version it built the snapshot itself and took up to 2.3 s. A 100-row list with a changed filter took 45 to 430 ms, a search 2 to 115 ms (an 8 KB search of 1,600 words with `acc=3` 0.25 to 0.41 s), a corporation's list 2 to 7 ms. Clients are keyed like the API rate limit below. Windows of clients idle for a minute are dropped once a minute. |
| App and job locks (`data/app.lock`, `data/refresh.lock`, `data/scheduler-<job>.lock`) | One directory each | Internal heartbeat | Removed by their owner on release; another process takes a lock over once its owner process is gone or its heartbeat is stale. A release that finds no `owner.json` for 100 ms logs `release_failed` and leaves the lock in place until then. A process killed while taking or releasing a lock can leave a `<lock>.staging-*`, `<lock>.owner-*` or `<lock>.released-*` entry beside it; the next process that takes that lock deletes entries older than an hour. |
| `logs/scheduler.log` | Operator-managed | `LOG_DIR` | The app appends and never rotates it: 37 MB after seven months on production. Rotate or prune with the host log policy. |
| HTTP problem log | Operator-managed | `LOG_DIR` | `http-problems.log` receives one JSONL record per `4xx`/`5xx` response. Rotate or prune with the host log policy when public traffic is high. |
| `logs/patient-fill/` | Operator-managed | Host cron | Written only by the optional `scripts/log-patient-fill.mjs` cron job, which appends without a limit (123 MB on production in December 2026). |
| Docker logs | 50 MB | `docker-compose.yml` | Five rotated files at 10 MB each. |
| API rate-limit store | Per client, 1 minute | `API_READ_RATE_LIMIT_MAX` | One counter per client for every API route, at `/api/*` and `/lp/api/*`, for GET, HEAD and POST alike; the Fastify rate-limit store expires it with the window. A client is its IPv4 address, or the /64 prefix of its IPv6 address: an IPv6 subscriber usually holds a whole /64 and could otherwise send from a new address for every request. |

## Backups

The `snapshot` job (daily at 11:51 UTC, and `npm run snapshot`) writes one backup:

1. A worker thread runs `VACUUM INTO` on its own connection. SQLite reads the database inside one read transaction, so the copy is consistent even while the app or a CLI command writes; uncommitted work is not in it.
2. The copy goes to a hidden temporary name and must pass `PRAGMA quick_check` before it is renamed to `lp-YYYY-MM-DD.db`.
3. Only then are backups beyond `BACKUP_RETENTION_DAYS` deleted, together with temporary files of runs that died. A file the cleanup cannot delete (for example one marked immutable, or a directory with a backup's name) stays, and the rest are still deleted. The new backup still counts as written: the failure goes to `rotation_error` and the log line `rotation_failed`, and the catch-up does not take the backup again because of it.

On a copy of the production database on 2026-12-03 the first backup, taken before the first killmail retention run, took about 4.3 s for 855 MB, and the HTTP thread was blocked for at most a few tens of milliseconds at a time during it. The old file copy blocked the HTTP thread for the whole job, 8 to 20 s on production.

Every attempt is recorded in the `kv` row `backup_status`. `/api/health` shows it under `backup` and reports `backup_failed` while the newest attempt failed, `stale_backup` when the newest good backup is more than 26 hours old, and `backup_rotation_failed` while old backups could not be deleted. The three do not show on the LP page's health chip; read them from `/api/health` `issues` and the logs, or in a browser where `<APP_URL>/lp/?ownerView=on` turned on the owner view (`README.md` describes it), whose chip reads `issues`. The hourly catch-up (minute 25) reruns a backup that failed, was missed because the app was down at 11:51, or has never run.

A backup is a plain SQLite file in rollback-journal mode. To restore one, stop the stack and copy it over `data/lp.db` after deleting `data/lp.db-wal` and `data/lp.db-shm`.

## Database file size

There is no VACUUM job. The monthly one blocked the HTTP thread for 40 to 70 s on production and built the rewritten database in memory (1.9 GB of RAM on a production copy). It also gained nothing lasting: computes rewrote the `calc` rows and fetchers replace market rows every hour, so the free pages it reclaimed were back within a day.

Without it, the file keeps its largest size so far and the free pages inside it are reused. On a production copy, the first start of this version and the first killmail retention run freed 116,000 pages (453 MB) of the file's 285,000. The file stays at 1.17 GB while new killmails and market data fill those pages, and backups stay at the size of the live data (666 MB) because `VACUUM INTO` leaves free pages out.

Operational checks:

```bash
node --input-type=module -e 'import("./dist/server/src/db.js").then(({ openDb, closeDb }) => { const db = openDb("./data/lp.db"); console.log(db.pragma("journal_size_limit", { simple: true })); closeDb(db); })'
sqlite3 data/lp.db "SELECT COUNT(*) FROM esi_cache;"
sqlite3 data/lp.db "SELECT MIN(killmail_time), COUNT(*) FROM killmails;"
ls backups/lp-*.db | wc -l
curl -s http://127.0.0.1:3004/api/health | jq .backup
```

Expected defaults: the app DB connection reports `67108864`, `esi_cache` stays at or below `20000` after fetcher cleanup, the oldest killmail is at most 91 days old, backup count stays at or below `BACKUP_RETENTION_DAYS` after the next backup, and `backup.last_error` is `null`. A separate raw `sqlite3` connection may report its own default `journal_size_limit` unless that connection sets the pragma too.
