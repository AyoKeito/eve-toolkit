# Portainer Deployment Guide

This stack runs one EVE LP Calculator container. The HTTP API, static frontend, data pipeline CLI entrypoints, startup warmup, and scheduler all run from the same image; the long-running container starts `node dist/server/src/index.js` directly so there is no npm wrapper process.

The application process takes a heartbeat-based singleton lock in `/app/data/app.lock` before opening SQLite. A second live HTTP/scheduler runtime pointed at the same bind-mounted data directory refuses to start, which keeps duplicate schedulers from starving the refresh jobs. The Compose service uses a stable `eve-lp` hostname and records process start time in the lock so Docker replacements can reclaim a dead owner even when Linux reuses the same PID number. One-off CLI commands still use the separate refresh lock. Every 30 seconds the running runtime checks that the lock still names it. If another process has taken it over, the runtime logs `lock_lost` and shuts down with exit code 1 instead of running a second scheduler; the restart policy then starts it again, and that start refuses to run while the other runtime holds the lock.

## Prerequisites

- Docker host can reach `https://esi.evetech.net`.
- Docker host can reach the official Fenris Creations (formerly CCP) SDE ZIP URL, or `SDE_JSONL_URL` points at an accessible mirror.
- Portainer can build from this repository, or the image has already been built and pushed to a registry.
- A `.env` file exists next to `docker-compose.yml` on the Docker host, or equivalent stack environment variables are configured in Portainer.

Use this `.env` shape:

```text
CONTACT_EMAIL=you@example.com
APP_URL=http://<docker-host>:3004
ADMIN_TOKEN=<long-random-token>
PORT=3004
HOST=0.0.0.0
TRUST_PROXY=0
API_READ_RATE_LIMIT_MAX=180
DB_PATH=/app/data/lp.db
LOG_DIR=/app/logs
LOG_LEVEL=info
SDE_JSONL_URL=https://developers.eveonline.com/static-data/eve-online-static-data-latest-jsonl.zip
BACKUP_RETENTION_DAYS=30
ESI_CACHE_MAX_ROWS=20000
ESI_REQUEST_TIMEOUT_MS=30000
CF_ZONE_ID=
CF_API_TOKEN=
```

Do not commit the real `.env` file.

## Path And Proxy Notes

The checked-in landing hub lives under `web/landing/` and is served at root `/`. The LP frontend lives under `web/lp/` and is served at `/lp/`; legacy root permalinks with a query string 301 to `/lp/` with the query preserved. The missions frontend lives under `web/missions/` and is served directly at `/missions/`, with mission detail pages under `/missions/:id` and arc timelines under `/missions/arc/:id`. The agent finder lives under `web/agents/` and is served at `/agents/` (API at `/api/agents`). Fastify also redirects `/about` to `/lp/about.html`, `/missions` to `/missions/`, and `/agents` to `/agents/`.

If the container is exposed directly on `:3004` with no reverse proxy, open `http://<host>:3004/` or `http://<host>:3004/missions/`. LP calculator API routes work at both `/api/*` and `/lp/api/*`; missions API routes are served under `/api/*`.

Set `TRUST_PROXY=1` only when the Fastify process is behind a trusted reverse proxy that strips client-supplied `X-Forwarded-*` headers and writes correct forwarded headers. The checked-in compose file currently sets `TRUST_PROXY: "1"` for proxied Portainer deployments; change it to `0` for direct host-port exposure.

For Cloudflare deployments, create a purge token with `Zone:Cache Purge:Edit` and put `CF_ZONE_ID` plus `CF_API_TOKEN` in Portainer environment variables. See `docs/CLOUDFLARE.md` for the Cache Rule, Tiered Cache setup, and `npm run cf:purge-static` deploy purge.

## Deploy From Portainer

1. Open Portainer.
2. Go to `Stacks` -> `Add stack`.
3. Name it `eve-lp`.
4. Use `Repository` mode and point Portainer at the repository containing this project.
5. Set the compose path to `docker-compose.yml`.
6. Add the environment variables from the `.env` shape above, or ensure the host-side `.env` file is present for the stack.
7. Confirm whether `TRUST_PROXY` should stay `1` for your proxy setup.
8. Deploy the stack.

If you use the web editor instead of repository mode, `build: .` will not have project files to build from. In that case, build and push an image first, then replace the compose `build:` block with that image name.

## Runtime Paths

The compose file bind-mounts these host directories:

```text
./data    -> /app/data
./backups -> /app/backups
./logs    -> /app/logs
```

SQLite, ESI cache rows, cached SDE ZIPs, daily snapshots, scheduler logs, and HTTP problem logs survive container restarts as long as those host directories remain in place.

Each daily backup holds the live data of `lp.db` without its free pages: 666 MB on a production copy in December 2026. At the default `BACKUP_RETENTION_DAYS=30`, plan for about 20 GB in `./backups`. Backups written by versions before December 2026 were full 1.17 GB file copies; they rotate out as new backups arrive. `ESI_CACHE_MAX_ROWS` defaults to `20000` and prevents cache growth if an upstream response gets an unexpectedly long expiry. `ESI_REQUEST_TIMEOUT_MS` defaults to `30000` and bounds individual ESI HTTP requests. See `docs/RETENTION.md` for the full bounded-storage table.

## Initial Bootstrap

On startup, the container launches a non-blocking `startup-warmup` scheduler job. It imports missing SDE data, fills missing or stale LP offers, cold prices, hot prices, and history, then recomputes the leaderboard on a worker thread while the HTTP port serves requests. If a scheduled recompute or `npm run compute` already holds the compute lock, the warmup logs `warmup_skip` with `fetcher:"compute"` and the next `compute-debounced` tick recomputes. Before that job starts and before the HTTP port opens, the app compares the importer version stored with the last SDE import against its own. After an update that changed the importer, it re-imports once:

- It re-imports the build recorded with the last import from `./data/sde/eve-online-static-data-<build>-jsonl.zip`, chosen by build number. Other cached builds are ignored, even one with a newer file date.
- If that file is missing, the log shows a `recorded_archive_missing` warning and the app downloads the latest archive from `SDE_JSONL_URL` and imports that instead.
- An archive whose build is lower than the recorded one, or that has no build number, is refused before anything is written.
- If the re-import fails, the container logs the error and exits rather than serve a leaderboard without its manufacture rows. The import checks every `blueprints.jsonl` row before it deletes anything (see "Data Pipeline" in `README.md`), so a failure leaves the database as it was.

Importer version 3 adds the faction names from `factions.jsonl` (table `factions`) that the LP page's Corporation / Faction box offers, so the first start of that version runs this re-import. On a production copy (SDE build 3772124, 2026-12-03) it took 2.2 s, inside the healthcheck's 30 s start period, and wrote 27 factions. The app log shows `re-imported cached SDE after importer change` with the counts, and the leaderboard recompute it schedules (`sde-importer-upgrade`) follows in the warmup job. A `corporations_without_faction_name` warning in that log names listed corporations whose faction has no name; they stay listed, and only their faction is missing from the box.

Importer version 4 builds station names the way the game shows them: the operation name, such as `School` or `Tribunal`, is left out where the SDE row's `useOperationName` is false. It rewrites 190 station names and the HQ station name of 18 corporations, 10 of them with an LP store, so those rows and drawers show the new HQ station name. A `stations_without_use_operation_name` warning in the log counts the stations whose SDE row has no `useOperationName` value and lists up to 20 of their ids; those stations keep the operation name, and nothing else changes. Build 3772124 has no such station.

Importer version 5 names a station on a planet or moon that has a name of its own the way the game does: `Amarr VIII (Oris) - Emperor Family Academy` instead of `Amarr VIII - Emperor Family Academy`. The names come from `uniqueName` in `mapPlanets.jsonl` and `mapMoons.jsonl`. In SDE build 3772124, 28 of the 5,211 stations orbit such a planet or moon, among them the HQ stations of 11 corporations, 9 of them with an LP store. From a database at importer version 4 the re-import took 2.2 s on a production copy (2026-12-04) and wrote 39 rows. The production database had no importer version recorded with its import (December 2026), so the first start after this update runs one re-import straight to version 5. On a copy of it that re-import took 2.2 s, inside the healthcheck's 30 s start period, and wrote 32,296 rows: 32,022 blueprint product and material rows that the older import did not have, 218 station names (190 without the operation name, 28 with the planet or moon name), 27 factions and 29 HQ station names. A `stations_without_english_unique_name` warning in the log counts the stations whose planet or moon has a `uniqueName` without an English name and lists up to 20 of their ids; those stations keep the name built from the system and the planet and moon numbers. Build 3772124 has no such station. The `sde_imported` log line counts the rows with a `uniqueName` as `named_planets` and `named_moons`, 44 and 138 in build 3772124. If a later build has none in `mapPlanets.jsonl` or `mapMoons.jsonl`, the import still runs, the stations on that file's planets or moons go back to the built names, and a `celestial_unique_names_missing` warning names the file. If a later build leaves one or both files out of the archive, the import runs too: the stations on that file's planets or moons go back to the built names, a `celestial_map_files_missing` warning names the missing file, and the `sde_imported` line shows `null` for its count. On build 3772124 with a file removed from the archive, that import wrote 15 rows without `mapPlanets.jsonl`, 24 without `mapMoons.jsonl` and 39 without both (2026-12-05). The 12:03 check records it as a success, so `/api/health` shows no `sde_refresh_failed`, and a startup re-import of such a build does not stop the container. The 15 other JSONL files the import reads rows from are still required: without one of them the import stops with an error that names the file. `celestial_map_files_missing`, `celestial_unique_names_missing` and `stations_without_english_unique_name` are in the log only; `/api/health` does not report them. After a startup re-import the app asks Cloudflare to purge the missions and agents API prefix (best effort, logged on failure), so `/api/agents` does not keep the old station names at the edge for its 24 hours.

Until a re-import has succeeded, `npm run compute` from the console refuses to run against the older import. Use these one-off commands only when you want to bootstrap or repair data explicitly from a container console:

```bash
npm run import-sde
npm run fetch-lp
npm run fetch-prices -- --tier=cold
npm run fetch-history
npm run compute
npm run snapshot
```

For a lighter connectivity check:

```bash
npm run fetch-prices -- --tier=cold --limit=20
npm run fetch-history -- --limit=20
```

The scheduler keeps data fresh after startup warmup finishes. The first SDE import can still take a while on an empty volume, so check the scheduler log before treating an empty leaderboard as final.

## Checking Regular Ingest

Portainer:

1. Open the `eve-lp` container.
2. Check `Logs` for JSON lines with `component:"scheduler"`.
3. Open `Console` and run:

```bash
tail -f /app/logs/scheduler.log
```

Expected scheduler cadence (UTC; EVE downtime starts at 11:00):

```text
startup-warmup       once when the server process begins
esi-prices-hot       every 15 minutes
compute-debounced    every 2 minutes (recomputes only when data changed)
fetcher-catch-up     hourly at minute 25, except 11:25
esi-prices-cold      hourly at minute 53
killmail-retention   daily at 04:41
snapshot             daily at 11:51
sde-refresh          daily at 12:03
esi-lp               daily at 12:09
esi-adjusted-prices  daily at 12:13
esi-history          daily at 12:17
killmails            daily at 12:37
esi-contracts        daily at 13:07
```

`fetcher-catch-up` reruns one of the five daily fetchers (`esi-lp`, `esi-adjusted-prices`, `esi-history`, `killmails`, `esi-contracts`) when its last run failed or its slot passed without a successful run, and reruns `killmails` while days in its window are due. It takes the same per-job lock as the scheduled run. When that run is still going, it logs `catch_up_skip` with reason `scheduled_run_in_progress` and no `due` field. The 12:25 catch-up meets the 12:17 `esi-history` run every day: the production log has 182 successful history runs of 13 to 19 minutes, started at 11:20 by the previous release over about 2,650 types, and this version requests about 3,900 types, so its runs take longer. A lock held by anything else (the startup warmup, a manual command) logs `catch_up_skip` with reason `refresh_lock_busy` and the `due` reason. The startup warmup takes the same locks and logs `warmup_skip`. A job that starts more than a second after its slot logs `late` with `late_ms`. A slot dropped because the process was blocked for more than 10 minutes logs `missed`. For a daily fetcher the next catch-up reruns it within the hour. The catch-up also reruns `snapshot` (the database backup) when the last backup failed, today's 11:51 slot passed without one, or none was ever recorded, so the first start of a new deployment takes a backup within the hour. `esi-prices-hot` and `esi-prices-cold` run again at their next 15-minute or hourly slot. A missed `killmail-retention` needs no catch-up: the next day's run deletes everything before its cutoff, and the table holds one day more until then.

`sde-refresh` records every attempt in the `kv` row `sde_refresh_status`: when it started and finished, whether it imported, found the imported build current, or failed, CCP's latest build as its HEAD request read it, the imported build, and for a failure the error and its stage. The stage is `download` when the archive could not be fetched from CCP, `import` when the archive arrived but the importer or the database refused it, or when the archive could not be written to `data/sde/` (no permission, disk full), and `check` when CCP names a build older than the imported one. The scheduled run, the catch-up and `npm run refresh-sde` all write it. The catch-up reruns the check when no attempt is recorded, when the most recent 12:03 slot passed without a successful check, and every hour after a `download` failure. An `import` or `check` failure would repeat on every hourly retry: the same archive would be refused again, and CCP changes the build it names only when it publishes after downtime. Their next try is the next 12:03 run, or the catch-up after it if that slot is missed. A retry of a build whose archive is already in `data/sde/` imports that file and downloads nothing. The first start of this version has no record, so its first catch-up runs one check; with the imported build current that is one HEAD request. While the latest attempt failed, `/api/health` lists `sde_refresh_failed` in `issues`, sets `status` to `degraded` and shows the record under `sde_refresh`. It does not show on the LP page, and neither do `backup_failed`, `stale_backup` and `backup_rotation_failed`: none of the four changes a number a visitor sees, so the page's health chip reads `visitor_status`, which leaves them out, and none of them turns it to `Needs attention`. Read them from `/api/health` `issues` and the logs, or on the page with the owner view described below. The next successful check clears `sde_refresh_failed`:

```bash
docker exec eve-lp sqlite3 /app/data/lp.db "SELECT value FROM kv WHERE key='sde_refresh_status';"
```

The owner view shows all four on the LP page in one browser. Open `<APP_URL>/lp/?ownerView=on` once, and that browser's header chip reads `status` and `issues`, turns to `Needs attention` for any of the four and lists every issue in its tooltip, which also says the owner view is on; `<APP_URL>/lp/?ownerView=off` turns it off. The switch is stored in the browser's `localStorage`, which the browser keeps per browser and per site address, so open the link at the address you view the page at. When `APP_URL` is a public address behind a proxy, such as `https://eve.example.com`, it and `http://<docker-host>:3004` are two addresses, and turning the switch on at one leaves it off at the other. The stored switch is never sent to the server; only the one page load with the parameter carries it. Every other browser keeps the visitor chip.

`npm run refresh-sde` runs the same recorded check and takes the same lock as the 12:03 run and its catch-up, so a manual run and a scheduled one never download or import at the same time. If a scheduled check is running, the command waits up to 60 seconds and then fails with `Refresh lock is held by scheduler:sde-refresh` (or `scheduler:sde-refresh-catch-up`) and the process id. Wait for that check to finish and read `sde_refresh` in `/api/health` before running it again. While the command runs, the catch-up logs `catch_up_skip` for `sde-refresh` with reason `refresh_lock_busy` and lock owner `manual:refresh-sde`.

`killmail-retention` deletes killmails from before the first day of the 90-day window, with their `killmail_items` rows and every fit whose last killmail they were, 1,000 killmails per transaction with a 10 ms pause between transactions. It logs `pruned` with the counts. The first run after an upgrade deletes the backlog: on a copy of the production database on 2026-12-03 that was 321,406 killmails, 2.17 million item rows and 99,512 fits in 322 transactions, about 15 s in total, with no transaction longer than about 50 ms. Later runs delete about one day of kills. There is no VACUUM job; `docs/RETENTION.md` explains why and what the database file size does instead.

`/api/fits/trending` serves stored results (table `fits_trending`, one row per window: 1, 3, 7, 14 and 30 days, and all 90). A worker thread with its own read-only connection recomputes all six after every successful `killmails`, `esi-contracts` and `esi-prices-cold` run (scheduled or catch-up), after a `killmail-retention` run that deleted killmails, and at startup when a window has no stored result, so the first start of this version computes them within seconds. On a production copy (2026-12-03) the computation took 4.2 s on the worker with 595,676 killmails and 2.3 s with the 274,270 left after retention; the HTTP thread was blocked at most 24 ms per refresh, while it stored the result. Requests that arrive while a refresh runs queue one more. The app log shows `trending fits stored` with `compute_ms` and `store_ms`, or `trending fits refresh failed` with the error; a failure leaves the previous result served with its `computed_at` and shows in `/api/health` as `fits_trending_failed` until a refresh succeeds. Before the first refresh finishes the route answers `503 fits_trending_not_ready`; a refresh that never finishes records no failure, so `/api/health` lists `fits_trending_missing` while a window has no stored result 10 minutes after startup. A manual `npm run fetch-killmails` does not refresh them; the next hourly cold price run does. A stored result holds each window's 200 most-lost fits, so the route refuses `class` with `400 unsupported_class` (a class filter over those 200 would leave out rarely lost classes); `/fits/` filters by class in the browser.

The leaderboard recompute (`compute-debounced`, the startup warmup and `POST /api/refresh`) runs on a worker thread with its own SQLite connection, one worker per run. It was measured on a production copy (31,023 offers, 2026-12-04) over 10 runs that each rewrote 26,239 `calc` rows, while the HTTP thread wrote the prices of 344 hot types every 150 ms, the market data version changed every 5 s and a request arrived every 25 ms. A run took 7.0 to 7.6 s. The longest event-loop delay per run was 127 to 181 ms in nine runs and 403 ms in one, about 170 ms after that run ended; p99 was 79 to 103 ms. With the same write and request intervals, a recompute on the HTTP thread delayed the event loop by 4.9 to 6.2 s per run. Uncached lists and offer details waited 1.1 to 1.5 s (p99) for the market snapshot rebuild that follows each data change; the rebuild reads on its own connection in slices of at most about 20 ms, so the wait does not hold the event loop. With the data version changing every 1.5 s instead, the longest delay per run was 136 to 261 ms over 8 runs, but an uncached list waited 1.8 to 4.4 s (median per run): a rebuild takes about 1.2 s, and one overtaken by a new change starts again.

The worker stores only the `calc` rows whose values changed, about 40 ms per write transaction with an 80 ms pause between transactions. Before it publishes, it waits while the HTTP thread rebuilds its market snapshot, so requests after the run do not wait for that rebuild; it then publishes in one transaction (66 to 81 ms in the runs above) and checkpoints the WAL. The HTTP thread skips its automatic checkpoints while the worker runs and resumes them when the worker exits; at that point at most 840 WAL pages were left to copy in the runs above. A run after a typical hot price update wrote 110.6 MB of WAL and a run with no change 0.5 MB, against 168.7 MB for every run before. The first run after upgrading to this version rewrites every row once (177.5 MB of WAL, 8.2 to 8.9 s), because older rows carry no content hash. The app log shows one `{"component":"recompute",...}` line per run with `rows_written`, `max_write_tx_ms`, `duration_ms` and `worker_start_ms`; a failure logs `recompute failed` with the error, leaves the previous leaderboard served and the recompute pending, and shows in `/api/health` as `compute_failed` until a run succeeds. A run with no result 10 minutes after it started is asked to stop, terminated if it is still running 3 s later, and recorded as such a failure (`recompute stopped (deadline)`). `/api/health` also shows `compute_stale` once the leaderboard has been marked for recompute for more than 30 minutes and no recompute has succeeded in those 30 minutes. In normal operation a mark is computed within about 10 minutes: the 2-minute tick, a `COMPUTE_DEBOUNCE_MS` of at most 5 minutes, one tick skipped behind a running recompute, and a run of under 10 s. `compute_stale` therefore means recomputes have stopped: the scheduler no longer runs `compute-debounced`, the compute lock stays held, or every run fails. If clearing the in-memory response caches or starting the Cloudflare purge fails after a run has published, the app logs `the recompute was published, but clearing the in-memory response caches or starting the Cloudflare purge after it failed` with the error, and the run still counts as a success. On SIGTERM a running recompute stops at its next check (at most about 1.7 s in the measurements, 3 s before the app terminates the worker), publishes nothing and is redone after the restart.

Memory: the worker's JavaScript heap peaked at 296 to 717 MB per run (the first run after upgrading is the largest) and is limited to 1.5 GB; a run past that fails with `ERR_WORKER_OUT_OF_MEMORY` like any other failure. Process RSS peaked at about 1.7 GB during a run on the production copy without requests and returned to within 15 MB of its starting anonymous memory after the worker exited; the remaining difference is file-backed pages of `lp.db`, which the kernel reclaims under pressure. Under the request load described above, RSS peaked at 1.76 to 2.16 GB per run, stood at 1.29 to 1.31 GB at the start of each run from the fourth on, and was 751 MB (504 MB anonymous) 60 s after the last run. When the recompute ran on the HTTP thread, RSS stayed about 155 MB of anonymous memory higher after every run, because glibc kept the freed heap.

`killmails` keeps the last `KILLMAILS_WINDOW_DAYS` (default and maximum 90) archive days complete, reading at most 7 due days per run, newest first. The older `KILLMAILS_BACKFILL_DAYS` is no longer read: it meant days back per run, and an older `.env.example` set it to 1. If it is still set in the stack, the fetcher logs `retired_env_ignored` and carries on with the 90-day window; remove it when convenient. Progress is in the `killmail_days` table. A day EVE-Ref has not published stays `pending` and every run asks for it again. After three 404s for a day that ended more than seven days ago it becomes `missing`: it is listed in the fetcher's `last_warning_msg` on every run and asked for once a day until it leaves the 90-day window. A download error (5xx, dropped connection, corrupt archive) fails the run and keeps the day `pending`. The next run retries it; after a second error the day waits 2 hours, then 4, 8 and 16, then a day between tries:

```bash
docker exec eve-lp sqlite3 /app/data/lp.db "SELECT day, status, attempts, next_attempt_at, last_error FROM killmail_days WHERE status != 'ingested' ORDER BY day;"
```

Each job writes `start` and then either `success` or `failure` to `/app/logs/scheduler.log`. Public HTTP `4xx` and `5xx` responses write one JSON line to `/app/logs/http-problems.log` with `request_id`, optional `client_id`, method, URL, status, duration, IP, user agent, and referrer. The LP, price, and history fetchers also update `fetcher_status`. When a run succeeds but keeps old rows for some items because ESI sent an empty body, `last_warning_msg` lists them and `/api/health` shows `fetcher_partial:<name>` until the next clean run. More than 5% of a run's items empty fails the run.

`esi-history` ends its 28-day window at the newest day ESI has published, read from the five types with the highest stored volume that traded on at least 27 of the 28 days, and never later than yesterday (the day before yesterday before 11:05 UTC). When that day is behind the clock, the app log shows `history_day_behind_clock` with `published_day` and `clock_day`. One day behind means ESI published late, and the run stays clean. Two or more days behind means ESI's history has stopped moving: the run still succeeds, `last_warning_msg` says `ESI market history ends at <day>, <n> days before <day>`, and `/api/health` shows `fetcher_partial:esi-history` until a run finds current history. When there is history to probe but every probe answers with no records, the window ends at the clock's day and the app log shows `history_probe_empty` with the probed type ids; the run's status does not change. When history is stored but no type traded on 27 of its 28 days, there is nothing to probe: the window ends at the clock's day and the app log shows `history_no_probe_types`. Each run also measures the sell-order share of every type from the buy and sell prices the price fetchers recorded for the days of that window (`price_days`), and logs `sell_order_shares` with `types`, `measured` (types with 7 or more usable days) and `pruned_price_day_rows`. `measured` is 0 until 7 days of prices are recorded after the first deploy of this version.

The runtime image includes lightweight operator tools: `curl`, `jq`, `ps`, `ss`, and `sqlite3`. For example:

```bash
docker exec eve-lp ps -ef
docker exec eve-lp ss -ltnp
docker exec eve-lp curl -s http://127.0.0.1:3004/api/health | jq
docker exec eve-lp sqlite3 /app/data/lp.db "SELECT name, last_success FROM fetcher_status ORDER BY name;"
```

Health and data freshness checks:

```bash
curl http://localhost:3004/api/health
sqlite3 /app/data/lp.db "SELECT source, build_number, release_date, imported_at FROM source_imports;"
sqlite3 /app/data/lp.db "SELECT max(updated_at) FROM prices; SELECT max(computed_at) FROM calc;"
sqlite3 /app/data/lp.db "SELECT name, last_success, last_error_at, last_error_msg, last_warning_msg FROM fetcher_status ORDER BY name;"
```

If `esi-prices-hot` fails with ESI `429`, leave only one stack/container running and let the next scheduled run retry after the upstream error window cools down.

## CLI Equivalent

From the repository directory on the Docker host:

```bash
docker compose up -d --build
docker compose logs -f eve-lp
tail -f logs/scheduler.log
```

Stop it with:

```bash
docker compose down
```

If host-side test runs accidentally leave `npm start`, `node dist/server/src/index.js`, or `tsx server/src/index.ts` processes behind in the staging checkout, inspect and clean them up from the repository directory:

```bash
npm run ops:ps
npm run ops:kill-extras
```
