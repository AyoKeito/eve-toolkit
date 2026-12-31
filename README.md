# EVE Toolkit

A self-hosted suite of EVE Online tools served from a single Node.js / Fastify process:

- a global **LP-store leaderboard** priced against live Jita market data with post-fee buy/sell ratios,
- a **mission & epic-arc** database with per-mission guides,
- an **NPC agent finder** grouped by system and ranked by hub density, and
- **public-contract / faction-BPC pricing** for items that trade only via contracts.

It imports the official JSON Lines SDE from developers.eveonline.com into SQLite, pulls loyalty-point
offers and market data from public ESI endpoints, computes depth-walked offer economics, and serves a
static vanilla-JS frontend from the same process.

The reference deployment runs at [eve.ayokei.to](https://eve.ayokei.to). This repository is the full
source; self-host your own instance with the steps below.

## Architecture

- **Backend:** Node.js 22, TypeScript, Fastify, SQLite via `better-sqlite3`.
- **Frontend:** static HTML/CSS/vanilla JS in `web/landing/`, `web/lp/`, `web/missions/`, and
  `web/agents/`. Dark mode default; the LP calculator has a desktop table and a mobile card layout.
- **Data:** the official EVE Online JSONL SDE, plus public ESI LP-store, market order, market
  history, and market price endpoints.
- **Runtime:** one HTTP process runs the API, the static frontend, the scheduler, and a startup
  data warmup.
- **Persistence:** `data/lp.db`, cached SDE ZIPs under `data/sde/`, daily SQLite backups under
  `backups/`, and scheduler / HTTP problem logs under `logs/`.

## Quick Start

Prerequisites:

- Node.js **22+** (`better-sqlite3` compiles a native addon: install/build on the OS that runs
  the app; a Linux host is recommended).
- Outbound network access to `https://esi.evetech.net` (ESI) and the SDE ZIP URL.

```bash
git clone <this-repo> eve-lp && cd eve-lp
cp .env.example .env          # then edit .env (see Environment below)
npm install
npm run build
npm start                     # serves http://localhost:3004
```

On first boot a non-blocking startup warmup imports the SDE, fills LP/market/history data, and
computes the leaderboard, so an empty database self-populates without any manual pipeline run. The
first SDE import can take a while on an empty volume; watch `logs/scheduler.log`. For a
containerized run, see [Docker](#docker-and-portainer) below.

## Environment

Required variables (the app refuses to boot without them):

```text
CONTACT_EMAIL=      # builds the ESI User-Agent; ESI requests are refused without it
APP_URL=            # deployment origin, e.g. https://example.com (not an app subpath)
ADMIN_TOKEN=        # secret for POST /api/refresh (sent as X-Admin-Token)
```

Set `APP_URL` to the origin root. The landing hub is served at `/`; the LP calculator at `/lp/`,
the missions frontend at `/missions/`, and the agent finder at `/agents/`.

Common optional variables:

```text
PORT=3004
HOST=0.0.0.0
TRUST_PROXY=0
API_READ_RATE_LIMIT_MAX=180
DB_PATH=./data/lp.db
LOG_DIR=./logs
LOG_LEVEL=info
SDE_JSONL_URL=https://developers.eveonline.com/static-data/eve-online-static-data-latest-jsonl.zip
BACKUP_RETENTION_DAYS=30
ESI_CACHE_MAX_ROWS=20000
ESI_REQUEST_TIMEOUT_MS=30000
CF_ZONE_ID=         # optional Cloudflare cache-purge integration
CF_API_TOKEN=       # token needs only Zone:Cache Purge:Edit
```

`.env.example` is the authoritative, fully commented list (it also covers the killmail-ingest and
public-contract-scan toggles). **Do not commit a real `.env`.**

The LP and missions headers show a browser-generated client ID persisted in local storage so
repeat reports from the same browser can be correlated; the server also returns a fresh
`X-Request-Id` per request and logs it for `4xx`/`5xx` responses in `logs/http-problems.log`.

## URL Layout

The landing hub is served at `/` from `web/landing/` (legacy root permalinks with a query string
301 to `/lp/`). The LP frontend is at `/lp/` from `web/lp/` (`/about` → `/lp/about.html`). The
missions frontend is at `/missions/` from `web/missions/`, with detail pages under `/missions/:id`,
arc timelines under `/missions/arc/:id` and the Anomic burners guide at `/missions/burners`. The
agent finder (NPC mission agents grouped by solar system and ranked by hub density) is at
`/agents/` from `web/agents/`.

The agent finder is one page (`web/agents/app.js`, with its logic in `web/agents/agents-util.js`).
It loads every mission agent in one request, which the page head starts before the scripts arrive,
and filters, groups and ranks the agents in the browser.

- **Filters.** One card across the top: corporation, type, level, division, security, locator and
  a minimum number of agents per hub. "Reset filters" shows while one of them is on. At 860px and
  below the groups fold away behind a "Filters" button that counts and names the ones that are on.
- **Hub list.** Tabs choose what a hub is (system, station, constellation or region). A row shows
  the number of agents of each level in five columns, tinted stronger for bigger numbers, and the
  total. A click on a column heading ranks the list by that column; it opens ranked by level 5.
  The list draws 100 hubs at a time. Up, Down, Home and End move through it.
- **Agent table.** The agents of the open hub, grouped by station with the best station first,
  because agents of one station can be worked without undocking. A button copies the hub's or a
  station's name for pasting into the game, a link opens the system on Dotlan, and a corporation's
  name narrows the page to that corporation.
- **Layout.** On a wide screen the list scrolls inside its own box beside the agent table; at
  860px and below the page is one column and a hub's agent table opens under its row. A click on a
  hub redraws only its highlight and its agent table.
- **Address.** The filters, the grouping, the ranking and the open hub are kept in the page
  address (`?corp=1000035&level=4&div=security&sec=high&sort=all&hub=30000142`), so a reload or a
  shared link shows the same view.

The burners guide is one page built from `data/missions/burners.json` (`web/missions/burners.js`).
A mission card shows your ship against the burner and the fits to choose from, then the fit under
your ship and the steps under the burner. The fit panel merges repeated modules into one row with a
count; the copy button always copies the unmerged EFT block. Below 900px the side menu becomes a
"Jump to" bar that sticks to the top. A card narrower than 680px stacks the two halves with the
steps above the fit, and on a phone each fit's module list starts folded.

The Fastify app keeps the public API at `/api/*`. LP calculator routes also have `/lp/api/*`
aliases; both `http://localhost:3004/api/health` and `/lp/api/health` are valid smoke checks.

## Development

From a checkout on the OS that will run the app:

```bash
npm install
npm run build
npm test
npm run lint
```

`npm test` runs every `server/test/*.test.ts` file through `scripts/run-tests.mjs`, which points
`TMPDIR` at a new `eve-test-run-*` directory under the system temp directory and deletes it when
the run ends, including after Ctrl-C or SIGTERM, so the scratch directories the tests create do
not pile up in `/tmp`. The wrapper passes a Ctrl-C or SIGTERM to every process the run started,
waits for them all to exit before it deletes the directory, and sends SIGKILL to any still running
10 s after the test runner ended. `KEEP_TEST_TMPDIR=1 npm test` keeps that directory and prints its path.
Arguments after `--` go to the test runner before the file list, so
`npm test -- --test-name-pattern="grouped row"` runs only the matching tests. `npm test` already
passes one `--test-reporter` (`scripts/test-reporter.mjs`), so node refuses a second one unless
every reporter gets its own `--test-reporter-destination`, given in the same order as the
reporters. A single file still runs without the wrapper, with the variables `npm test` sets so the
checkout's `.env` is not read:
`DOTENV_CONFIG_PATH=/dev/null APP_URL=https://eve-toolkit.test CONTACT_EMAIL=tests@eve-toolkit.test npx tsx --test server/test/sde-import.test.ts`.
Its scratch directories then stay in `/tmp`, and the stderr check below does not run.

A clean `npm test` run prints nothing to stderr, so a new warning stands out. Node's test runner
prints what a test file writes to stderr among the results on stdout; `npm test` runs it with
`scripts/test-reporter.mjs`, which writes each such line to stderr instead, prefixed with the
test file's path. When every test passes but something reached stderr, the wrapper prints the
number of lines and the first 10 and exits with 1. A failing run keeps its own exit code. A test
that makes the code log a warning or an error on purpose captures that call and asserts on it
(`captureConsole` in `server/test/test-output.ts`). A test that uses MockTimers turns them on with
`enableMockTimers` from the same file, which drops the ExperimentalWarning Node 22 prints the first
time a process enables them. `RUN_TESTS_ALLOW_STDERR=1 npm test` lets a run with stderr output
pass, for a debugging run that prints on purpose. A process started in a session of its own
(spawn's `detached` option) is not waited for unless it holds the test command's stderr. Then the
wrapper waits up to 5 s after the rest of the run has exited; if that stderr is still open, the
wrapper stops reading it, says so and exits with 1, also with `RUN_TESTS_ALLOW_STDERR=1`, because
anything written there later would go unchecked. When whatever reads the wrapper's stderr closes
early, as `head` does in `npm test 2>&1 | head`, the wrapper stops copying but still counts the
lines and deletes the directory. In a terminal the results print without colours: Node's reporter
colours its output only when stderr is a terminal, and the wrapper reads the runner's stderr
through a pipe.

`server/test/prose-dashes.test.ts` fails when an emdash, or an en dash with white space on both
sides, appears in this README, `docs/*.md`, a page under `web/` or the text a page script shows to
visitors. It finds those files with `git ls-files`, so `npm test` needs a git checkout that git
accepts for the user running it. In an export without `.git`, such as one made with `git archive`,
or in a checkout git refuses for "dubious ownership", that test fails and its message says why.

If you develop from a network-mounted checkout, run dependency installs and final verification in
the same OS that will run the app (the native `better-sqlite3` build is platform-specific).

Avoid leaving host-side `npm start` / `npm run dev` processes running against a shared checkout;
the app refuses to start a second live HTTP/scheduler runtime for the same data directory. For
short host-side checks use `npm run dev:timed` (a 20-minute-by-default wrapper that terminates the
dev process group when it expires). Inspect or clean up stray runtimes with `npm run ops:ps` and
`npm run ops:kill-extras`.

## Data Pipeline

The startup warmup imports missing SDE data, fills missing or stale LP/market/history data, and
recomputes the leaderboard before handing off to the normal scheduler cadence. To run the same
steps explicitly:

```bash
npm run import-sde
npm run fetch-lp
npm run fetch-prices -- --tier=cold
npm run fetch-history
npm run fetch-contracts
npm run compute
npm run snapshot
npm run build
npm start
```

Limited smoke tests are supported for the price and history fetchers:

```bash
npm run fetch-prices -- --tier=cold --limit=20
npm run fetch-history -- --limit=20
```

`npm run import-sde` streams selected members from the official JSONL SDE ZIP. The ZIP is cached
under `data/sde/` and is not extracted into the repo tree; import metadata lives in
`source_imports`.

An import first reads and parses every member and compares the rows it would write with the
stored tables. Then one transaction writes only the rows that differ, plus the `source_imports`
row, so readers see either the previous SDE or the new one. That transaction takes the write lock
before its first statement. While another connection holds the lock (the recompute worker during
one of its write transactions of about 40 ms, or a CLI command), the import waits for it up to
5 s; if the lock is still held after that, the import fails and the previous SDE stays in place.

The 12:03 SDE check, its catch-up and the startup warmup do the reading and comparing on a worker
thread with its own read-only connection; the HTTP thread runs only the write. On a production
copy (2026-12-04), moving from build 3766037 to 3772124 changed 1 of 112,279 rows: the worker
parsed for 1.2 s and compared for 0.2 s, and the write took 3 ms. A test build that changes every
row took 257 ms to write; the previous importer rewrote every row on every import and held the
HTTP thread for 254 to 665 ms. When the worker was added, its heap peaked at 244 to 250 MB and
the process RSS at 445 to 450 MB, against 372 to 381 MB with the previous importer; the worker
exits after each import. Importer version 5 also reads the planet and moon names (below). One
script ran a whole import with the worker on a production copy at importer version 4, four times
with each version (2026-12-04). With version 5 the worker parsed for 2.0 s instead of 1.2 to
1.3 s, the import took 2.4 to 2.5 s instead of 1.7 to 1.8 s, and the process RSS peaked at 454 to
461 MB instead of 430 to 439 MB. The worker's heap peaked at 249 to 259 MB with both versions.
`npm run import-sde`, `npm run refresh-sde` and the re-import at startup after an
importer change (below) start no worker: they read, parse and compare on the main thread of their
own process. The CLI serves no requests, and the startup re-import runs before the HTTP port
opens. Each import logs one `sde_imported` line with `parse_ms`, `compare_ms`, `rows_written` and
`apply_ms`.

Manufacturing recipes come only from the SDE's `blueprints.jsonl` (tables `blueprint_products`
and `blueprint_materials`). The import parses every row before it deletes anything. Blueprints
with no manufacturing activity, no product or no materials are skipped, since there is nothing to
build. Anything else it cannot read stops the import with an error that quotes the row: a `_key`
that is missing or not a positive integer, a `products` or `materials` entry without a positive
integer `typeID` and `quantity`, a `_key` that appears twice, or a `typeID` listed twice in one
blueprint's products or materials. A non-empty file that yields no recipe at all stops it too. A
failed import changes no table.

Faction names come from `factions.jsonl` (table `factions`: `faction_id` from `_key`, `name` from
`name.en`), parsed before anything is written, like the blueprints. A missing or empty file stops
the import with an error that names `factions.jsonl`, and so does a row without a positive integer
`_key`, a `_key` that appears twice, or a row without `name.en`. A listed corporation whose
`faction_id` has no row in `factions` stays listed and keeps its own filter; the import logs it
once per run as a `corporations_without_faction_name` warning with each `corp_id` and
`faction_id`, and that faction is left out of the `/api/corps` faction list. `/api/health` does
not report it.

`npcStations.jsonl` has no station names, so the import builds the in-game name: system, planet
in Roman numerals, ` - Moon <n>` for a station on a moon, then ` - ` and the owner corporation.
The operation name (`Assembly Plant`, `School`) follows the owner only where the row's
`useOperationName` is true. Build 3772124 sets it false on 190 of 5,211 stations (155 School, 32
Tribunal, 3 Refinery), and ESI names those without it: `Kanta IV - Royal Amarr Institute`, while
the same corporation's `Emrayur III - Moon 1 - Royal Amarr Institute School` keeps it. A row
without a boolean `useOperationName` keeps the operation name, and the import logs those rows
once per run as a `stations_without_use_operation_name` warning with their count and up to 20
station ids. The re-import that brought this rule (importer version 4) rewrote 208 rows of a
production copy at importer version 3 in 1.5 s (2026-12-04): the 190 station names and the HQ
station names of 18 corporations, 10 of them with an LP store.

Some planets and moons have a name of their own, the `uniqueName` of their row in
`mapPlanets.jsonl` or `mapMoons.jsonl`. Where the body a station orbits (its `orbitID`) has one,
its English `uniqueName` replaces the system, planet and moon part of the station name:
`Amarr VIII (Oris) - Emperor Family Academy`, and for a moon, whose `uniqueName` already names the
planet, `Kor-Azor Prime IV (Eclipticum) - Moon Griklaeum - Ishukone Corporation Factory`. Build
3772124 has 44 such planets and 138 such moons, and 28 stations orbit them; ESI gave all 28 these
names on 2026-12-04, and kept the built name for `Kor-Azor Prime II - Kor-Azor Family Bureau`, on
an unnamed planet of the same system, and for `Zarzakh - Deathless Custodians - The Fulcrum`,
which orbits a star. The two files are 275 MB unpacked, so the import parses only their lines that
contain `"uniqueName"`, 182 of 412,864. The `sde_imported` line counts the rows with a
`uniqueName` as `named_planets` and `named_moons`: 44 and 138 in build 3772124. A file with no such
row, as in a build that dropped or renamed the field, does not stop the import. The stations on
its planets or moons get the built names, and the import logs a `celestial_unique_names_missing`
warning that names the file. A `uniqueName` without an English name leaves the built name, and the
import logs those stations once per run as a `stations_without_english_unique_name` warning with
their count and up to 20 station ids.

The import reads 18 of the 102 members of build 3772124's archive. It goes on without either map
file. If the archive lacks one of them, the stations on the planets or moons that file names get
the built names, the other file's names are still used, the missing file's count is `null` in the
`sde_imported` line, and the import logs one `celestial_map_files_missing` warning that names the
file. A moon's `uniqueName` names its planet too, so without `mapPlanets.jsonl` only the 11
stations on named planets change, and without `mapMoons.jsonl` only the 17 on named moons. Build
3772124 with the file deleted from a copy of its archive, imported over that build's names on
2026-12-05, wrote 15 rows without `mapPlanets.jsonl` (11 station names, 4 HQ station names), 24
without `mapMoons.jsonl` (17 and 7) and 39 without both (28 and 11). A map file that is in the
archive but cannot be read, such as a corrupt ZIP entry, stops the import with the ZIP reader's
error. An archive without any one of the 15 other JSONL files the import reads rows from stops the
import with an error that names the file. `celestial_map_files_missing`,
`celestial_unique_names_missing` and `stations_without_english_unique_name` are in the log only;
`/api/health` does not report them.

The 18th member, `_sde.jsonl`, holds the build number. A download without a build number in it is
refused before the import, and so is an archive without one when the database already records a
build, as at the 12:03 check and the startup re-import. The startup warmup, which imports only when
the database has no SDE import, no corporations or no types, and `npm run import-sde` take the
newest archive in `data/sde` as it is: if someone put one there by hand without `_sde.jsonl`, they
import it and record no build number.

The re-import that brings the planet and moon names (importer version 5) runs at startup. From a
database at importer version 4 it took 2.2 s on a production copy (2026-12-04), against 1.4 to
1.5 s for the same re-import by version 4, and rewrote 39 rows: the 28 station names and the HQ
station names of 11 corporations, 9 of them with an LP store. Production had no importer version
recorded on that date, so its first start re-imports every table: 2.2 s and 32,296 rows on a copy
of the production database as it was.
After a startup re-import the app asks Cloudflare to purge the missions and agents API prefix, as
the scheduled refresh does.

Each import stores the importer version (`sdeImporterVersion` in
`server/src/lib/sde-import-record.ts`) as `importerVersion` in its `source_imports` row. When a
code change bumps that number, the app re-imports once on its next start, before it starts the
scheduler or opens the HTTP port, and marks the leaderboard for recompute:

- It re-imports the build recorded in `source_imports` from
  `data/sde/eve-online-static-data-<build>-jsonl.zip`, picked by build number. Other cached
  builds are ignored, even one with a newer file date.
- If that file is missing, it logs a `recorded_archive_missing` warning, downloads the latest
  archive from `SDE_JSONL_URL` and imports that.
- It refuses an archive whose build is lower than the recorded one, or that has no build number,
  before writing anything.
- If the re-import fails, the app logs the error and exits instead of serving.

`npm run refresh-sde` and the daily `sde-refresh` job run the same re-import when CCP's build
number is unchanged but the importer version is not. Until a re-import has succeeded,
`npm run compute` refuses to run against the older import.

`npm start` runs the HTTP API, startup warmup, and the built-in scheduler. Scheduler times are
UTC. Hot prices refresh every 15 minutes and cold prices hourly at :53. Killmails older than 90
days are deleted at 04:41. The daily jobs start after EVE downtime (11:00): database backup 11:51,
SDE check 12:03, LP offers 12:09, adjusted prices 12:13, market history 12:17 (ESI publishes the
previous day at 11:05), killmails 12:37 and public contracts 13:07. There is no VACUUM job; see
[`docs/RETENTION.md`](docs/RETENTION.md) for why and for what the file size does instead.

The market history run summarizes the 28 days ending at the newest day ESI has published. It
first requests the five types with the highest stored 28-day volume that traded on at least 27 of
the 28 days (Tritanium, Pyerite, Mexallon, Isogen and Nocxium on a production copy in December
2026), and the newest date in their answers is that day, never later than yesterday (the day
before yesterday before 11:05). The run reads their answers again from the ESI cache, so this costs no extra
request. When ESI has not published yesterday yet, the window ends the day before, instead of
counting yesterday as a day without trades for every type. If the newest day is 2 or more days
behind, the run is recorded with a warning and `/api/health` shows `fetcher_partial:esi-history`
until a run finds current history. With no type to probe, or empty answers, the window ends at
the clock's day (yesterday, or the day before yesterday before 11:05 UTC). Empty answers log
`history_probe_empty`; stored history with no type to probe logs `history_no_probe_types`.

Each fetcher run that changed market or offer data marks the leaderboard for recompute, and the
`compute-debounced` job recomputes it at the first 2-minute tick at least `COMPUTE_DEBOUNCE_MS`
(default 30 s) after the first mark.
The recompute runs on a worker thread with its own SQLite connection, so the HTTP thread keeps
serving while it runs (5 to 8 s on a production copy in December 2026). It stores only the `calc`
rows whose values changed, in write transactions of about 40 ms with an 80 ms pause between them,
then publishes the new lists in one short transaction. A run that changes nothing still publishes
and counts as a compute; `calc.computed_at` is when a row's values last changed. A failed run
publishes nothing, leaves the leaderboard marked, and is retried at the next tick; the app log
shows `recompute failed` with the error and `/api/health` shows it as `compute_failed`. A run with
no result after 10 minutes is stopped and fails the same way. When the leaderboard has been marked
for more than 30 minutes and no recompute has succeeded in those 30 minutes, `/api/health` shows
`compute_stale`; a normal mark is computed within about 10 minutes, even with the longest
`COMPUTE_DEBOUNCE_MS` (5 minutes). Each successful run logs one `{"component":"recompute",...}`
line with the rows written, the longest write transaction and the duration.

An hourly catch-up at :25 (not 11:25) reruns a daily fetcher, the backup or the SDE check whose
last run failed, or whose slot passed without a successful run, and reruns killmails while days
in their window are due. A job that starts more than a second after its slot logs `late` in
`scheduler.log`; a slot node-cron drops (more than 10 minutes late) logs `missed`. When a due
job's own scheduled run still holds its lock, the catch-up logs `catch_up_skip` with reason
`scheduled_run_in_progress`. That happens at 12:25 every day. The production log has 182
successful history runs of 13 to 19 minutes; they started at 11:20 under the previous release,
which requested about 2,650 types. This version requests about 3,900 types, so a run that starts
at 12:17 is still going at 12:25. Hot and cold prices run again at their next slot; a missed
killmail retention run waits for the next day.

Every SDE check (12:03, the catch-up, and `npm run refresh-sde`) is recorded in the `kv` row
`sde_refresh_status`, which `/api/health` shows under `sde_refresh`. A check succeeds when it
finds the imported build current (one HEAD request) or imports a new one. A check that could not
reach CCP or download the archive is retried every hour. Two failures would repeat on every
retry until CCP publishes again after downtime: the archive arrived but the importer or the
database refused it, or CCP named a build older than the imported one. Their next try is the
next 12:03 slot; the catch-up reruns them only if that slot is missed. A retry of a build whose
archive is already in `data/sde/` imports that file instead of downloading about 100 MB again.
On the first start of this version there is no record yet, so the first catch-up runs one check:
a single HEAD request while the imported build is CCP's latest. `npm run refresh-sde` takes the
same lock as the scheduled check and its catch-up, so the two never download or import at once;
it waits up to 60 seconds for a running check and then fails with `Refresh lock is held by
scheduler:sde-refresh...`.

The backup (`npm run snapshot` runs the same job) writes a `VACUUM INTO` copy of `lp.db` from a
worker thread, checks it with `PRAGMA quick_check`, renames it to `backups/lp-YYYY-MM-DD.db`, and
only then deletes backups beyond `BACKUP_RETENTION_DAYS`. `/api/health` reports the last attempt
under `backup`, with the issues `backup_failed`, `stale_backup` and `backup_rotation_failed` (the
backup was written but old ones could not be deleted).

`backup_failed`, `stale_backup`, `backup_rotation_failed` and `sde_refresh_failed` do not show on
the LP page for visitors: none of them changes a number a visitor sees, so none of them turns the
header chip to `Needs attention`.
They set `/api/health` `status` to `degraded` and are listed in its `issues`, and the failures are
in the logs; read them there.

The owner can see them on the page too. Opening `<APP_URL>/lp/?ownerView=on` turns on the owner
view in that browser, and `<APP_URL>/lp/?ownerView=off` turns it off. The page stores the switch in
that browser's `localStorage` (key `lp:ownerView`) and removes the parameter from the address bar,
keeping every other parameter. The browser keeps `localStorage` per browser and per site address,
so open the link at the address you view the page at: `http://<docker-host>:3004` and an `APP_URL`
such as `https://example.com` are two addresses, and turning the switch on at one leaves it off at
the other. With the owner view on, the header chip and the status dot read
`status` and `issues`, so any of the four turns the chip to `Needs attention`, and the chip's
tooltip lists every issue, says that the owner view is on in this browser and how to turn it off.
A body without `status` shows `Unavailable`. Every other browser, and this one with the owner view
off, shows the visitor chip. The stored switch is never sent to the server; only the one page load
with the parameter carries it. The API requests, their cache keys and ETags, the page's own URL,
copied links and the CSV link are the same with it on or off.
Any other value, such as `?ownerView=yes`, changes nothing and logs a console warning naming the
two accepted values; a browser that blocks storage stays in visitor mode and logs a warning too.

Hot prices cover the market types behind the first 100 rows of each of the eight materialized
default sorts, the rows the leaderboard page loads (426 types on a production copy in December
2026, capped at 500). The cold run reads the whole Forge order book in bulk pages; if a page
fails or comes back empty before the last page, the run fails and every type keeps its previous
prices until the next hourly run. Once every page is read, the run writes 100 types per
transaction and lets waiting requests run between transactions. A type's prices and order book
rows are written in the same transaction, so for about a second some types carry the new prices
and the rest the previous run's; the leaderboard is marked for recompute once, after the last
transaction. If a write fails, the types already written keep their new prices, the others keep
the previous ones, the run is recorded as failed, and the next hourly run writes every type
again. On a copy of the production database on an NVMe disk (2026-12-04, 6,632 types) the
longest block of the run was 52 to 154 ms, against 0.79 to 1.07 s when every type was written
without a break. Reading and sorting the bulk pages blocks for 43 to 65 ms at a time and a write
transaction for 11 to 30 ms. The longer blocks are transactions whose commit also copied the WAL
into the database file: a copy of 1,000 pages took 67 to 120 ms on its own on the production
disk, so expect blocks of about 90 to 150 ms there a few times per run. An ESI 5xx is retried up to three times, after 2,
4 and 8 seconds. When a response reports fewer than 20 errors left in the error-limit window (the
fetch concurrency of 15 plus 5), every request waits for the window to reset first. A dropped
connection or timeout is retried once.

`npm run fetch-contracts` scans The Forge's public contracts (configurable via
`CONTRACT_PRICE_REGIONS`) and rolls scam-filtered ask aggregates into `contract_prices`, which
value contract-only LP products (faction blueprint copies) on the patient basis with a
`CONTRACT_PRICED` flag. The first run sweeps items for every active `item_exchange` contract
(~34k requests, roughly 40 minutes) and is **not** part of startup warmup. Run it manually once
after deploying; the daily run afterwards only touches new contracts.

Each run writes a region's listing 5,000 contracts per transaction and lets waiting requests run
between transactions. Contracts that left a region's listing are marked gone only after that
region's whole listing is written, so until then a reader sees the previous state plus the new
contracts, which have no items yet. `contract_prices` is rebuilt once, at the end of the run. If
a write fails, the contracts already written stay, none in that region is marked gone, and the
hourly catch-up runs the job again. Regions scanned earlier in the same run keep the gone marks
they already got. On a production copy replaying one day of changes (34,730 contracts listed in
The Forge, 2,909 new, 3,093 gone), the longest block of the run fell from 0.43 to 0.69 s to 107
to 118 ms; the longest one left is the `contract_prices` rebuild. The rebuild waits for the write
lock when another connection holds it.

## API

- `GET /api/offers/top`: ranked offer rows. Equivalent query strings share one cached response
  (`canonicalOfferQuery` in `server/src/api/query.ts` lists the rules). Uncached computations
  are charged to the client by the time they take: 10 s a minute per client (an IPv6 client per
  /64). Past that the answer is `429 live_compute_rate_limited` with `Retry-After`.
  A positive `minLpPerDay` keeps offers whose `sellable_lp_per_day` at the selected valuation is
  at least that amount. Rows without an estimate are excluded. This filter works independently
  of `minVolume` (units per day) and the sort order. Both minimums default to zero (off).
  Three parameters pick an owner, and only one applies: `corp=<corp_id>` beats
  `faction=<faction_id>`, which beats the name search `corpSearch`; the others are dropped from
  the cache key. `faction` lists the offers of every corporation in that faction that
  `/api/corps` lists, and relaxes the discovery guardrails the way `corp` does (see below). It
  is read like `corp`: text is ignored, a decimal is rounded down, and 0, a negative number or an
  id no listed corporation has returns no rows. A faction list groups identical offers into one
  row the way the full list does, counting only that faction's corporations: `store_count` is how
  many of them sell the offer, `store_options` names them, and a store of another faction that
  sells the same offer is in no group. `store_options` lists the stores least risk first: by
  access tier (highsec, lowsec, then nullsec), then by the tier of the corporation's HQ, then by
  corporation name. A grouped row takes its `offer_id`, `corp_id`, `corp_name`, `risk_tier` and HQ
  station from the first of them, so the sort does not change which store a row names; in a
  faction list that is the faction's first store. The three Servant Sisters of EVE stores that
  sell Cybernetic Subprocessor - Basic all have their HQ in nullsec X-7OMU, and the row names
  Sisters of EVE, the one of them with highsec stations. `showDuplicateStores=true` lists every
  store's row instead. A corporation list holds one store's rows, so `showDuplicateStores` does nothing there
  and is dropped from its cache key. Faction lists are not precomputed. On a production copy
  (2026-12-03) the first 100 Caldari State rows took 44 ms from `calc` and 112 ms with a live
  parameter such as `acc=5`; they group 1,806 store rows from all 49 Caldari State corporations,
  up to 49 in one row. With `showDuplicateStores=true` they took 9 ms and 82 ms and held 13
  distinct offers.
- `GET /api/offers/top.csv`: the same result as CSV. Its last two columns are `isk_per_hour`, at the
  request's `lpPerHour` (30000 when none is given), and `sellable_lp_per_day`. Both are empty for a
  row without 28-day market volume, and `isk_per_hour` also for a contract-priced row.
- `GET /api/offers/:id`: a full calculation breakdown.
- `GET /api/corps`: corporation picker options: `rows`, one per listed corporation, and
  `factions`, one per faction with at least one listed corporation (`faction_id`, `name`,
  `corp_count` and `corp_ids`, sorted by name).
- `GET /api/corp/:id`: one corporation plus its filtered rows; computed per request, so each
  request spends from the same budget (2-7 ms on a production copy). It ignores `faction`.
- `GET /api/agents`: NPC mission agents joined to systems, stations, constellations, regions, and
  divisions: every corporation's, or one corporation's with `corp`.
- `GET /api/agents/corps`: the corporations that have agents, for the agent finder's picker.
- `GET /api/contract-prices`: scam-filtered public-contract ask aggregates for contract-only
  types (optional `type`).
- `GET /api/missions`: mission list rows, filterable by level, faction, type, arc, and search.
- `GET /api/missions/:id`: mission details with pockets, NPCs, objectives, and neighbors.
- `GET /api/missions/health`: mission import status and row counts.
- `GET /api/arcs`: arc summaries.
- `GET /api/arcs/:id`: an ordered mission timeline for one arc.
- `GET /api/health`: fetcher freshness, fetcher runs that skipped items or, for market history,
  found ESI's newest day 2 or more days behind (`fetcher_partial:<name>`),
  database size, empty-table issues (`empty_table:factions` until an SDE import by importer
  version 3 or later), the last database backup (`backup_failed`, `stale_backup`,
  `backup_rotation_failed`), SDE metadata, the last SDE check (`sde_refresh`; issue
  `sde_refresh_failed` while the latest check failed), the stored trending-fits result and its last refresh
  (`fits_trending`; issue `fits_trending_failed` when the last refresh failed, `fits_trending_missing`
  when a window still has no stored result 10 minutes after startup), the last leaderboard
  recompute (`last_full_compute` and `compute`: last attempt, trigger, last success, last error,
  duration, rows, rows written and longest write transaction; issue `compute_failed` while the
  latest attempt failed, `compute_stale` while the leaderboard has waited more than 30 minutes for
  a recompute and none succeeded in that time), and the in-memory response caches' entries and
  bytes (`memory_caches`).
  `status` is `degraded` while `issues` lists anything. `visitor_status` and `visitor_issues` are
  the same without `backup_failed`, `stale_backup`, `backup_rotation_failed` and
  `sde_refresh_failed`; the LP page's header chip reads them, so those four do not show on the page
  and are read from `issues` and the logs, or on the page in a browser with the owner view on
  (`/lp/?ownerView=on`, see above), where the chip reads `status` and `issues`. Any other issue
  counts as a data problem and shows.
  It reads a few indexed rows per request and scans no table.
- `POST /api/refresh`: recomputes the leaderboard now and answers `{ "status": "ok", "rows": n }`
  once the result is published (about 5 to 8 s; other requests are served meanwhile). It answers
  `409 refresh_busy` at once while a CLI data command or another recompute (scheduled, startup or
  `npm run compute`) holds its lock. Requires `X-Admin-Token`.

The leaderboard, item search and Manufacturer mode include all stores with an earnable LP
source by default. This includes CONCORD, DED, ORE, the empire militias and the pirate
insurgency militias Malakim Zealots and Commando Guri. The last two have no agents and pay LP
for insurgency sites. **Standard LP only** (`standardLpOnly=true`) excludes special sources
such as CONCORD and DED. **Sec L4+** (`hideNoSecurity=true`) requires a level 4 or 5 Security
agent. Selecting an owner bypasses both filters. Older links using `includeSpecial=false`
still select standard LP only. The retired `includeFW` parameter has no effect.

The ordinary leaderboard shows all access tiers with `minVolume=0`, **No warns** and
**No vanity** enabled, blueprint copies hidden and Jita-only pricing off. An item search
with at least one term defaults to `bpc=all` and `hideSuspicious=false`. Manufacturer mode
defaults to `bpc=manufacture` even during a search. Explicit BPC and warning selections
override these defaults. The page restores the previous filters when leaving each view.

Open a manufacture row and enter a **Sell price (ISK/unit)** under **Products** to
calculate profit at your expected price per finished unit before fees. The drawer
uses the full output across all runs and the selected sale fees, even without a
market ask. The market quote's fill time and relist discount do not apply to a
manual price. Clear the field or click **Reset** to restore the market calculation.
Prices stay in memory per offer until reset or reload. They never enter requests,
leaderboard rankings, shared links or CSV exports.

A direct sale of a blueprint copy requires a fresh `is_bpc=1` contract quote per run.
Originals can share the same type ID. Their bids, asks and trading history provide no price
or volume estimate for the copy. Build minerals (SDE group 18) use saved Jita 4-4 asks
first, then other orders in The Forge for any shortfall. If the saved orders run out,
the calculator estimates missing units at the highest ask used and flags insufficient depth.
Costs, ISK budget limits, the Jita filter and warnings all use that sourcing rule. Other
inputs retain regional pricing.

Rows below 100 units and 250M ISK of average daily market volume get `LOW_VOLUME`.
A known `sellable_lp_per_day` below 30,000 on the selected valuation basis adds
`LOW_LP_PER_DAY`, regardless of `minLpPerDay` or `lpPerHour`. Both flags stay visible.
When both describe the output, **No warns** counts them once. Low volume on a required
input or build material counts independently. A strong flag or two independent warnings
hide the row while **No warns** is on.

A row whose required input or build material has no regional sell orders and no fresh
public-contract ask (read within the last 30 days) gets the strong `UNPRICED_INPUT` flag, shows
its cost and profit as unknown instead of pricing that leg at 0, and is hidden with the other
suspicious rows. An output with no sell order and no contract ask has no
listing price: its sell-order value, net profit, ISK/LP and ROI are unknown, and the row gets the
strong `NO_SELL_ORDERS` flag in place of `THIN_BOOK` and `OFF_HUB` and is hidden the same way. The
output's `SLOW_FILL`, `WIDE_SPREAD` and `PRICE_SPIKE` rules stay off on such a row too, because
there is no sell order for them to describe.
A required input or build material with no sell order but fresh public-contract asks is priced at
the cheapest ask. When that leg is 5% or more of the row's priced capital it gets the warn flag
`CONTRACT_PRICED_INPUT`, which names the leg, the number of asks and the day they were read, in
place of `THIN_BOOK`, `OFF_HUB`, `WIDE_SPREAD` and `PRICE_SPIKE`. Each such leg gets its own flag,
so two of them make a row suspicious. `LOW_VOLUME`, `NO_HISTORY` and the plain `SLOW_FILL`
(quantity against market volume) read the leg's market history and still apply. A leg with no
market history at 5% or more therefore gets `CONTRACT_PRICED_INPUT`, `LOW_VOLUME` and `NO_HISTORY`,
three warnings, and the row is suspicious on that leg alone, as it was with the four warnings
(`LOW_VOLUME`, `THIN_BOOK`, `OFF_HUB`, `NO_HISTORY`) such a leg got before this flag existed. On a
production copy of 2026-12-05 the one such leg is Taisu Magdesh's Insignia, a required input of
the 10 Raven Navy Issue Blueprint offers (20 rows) with no market history. It is at most 2.3% of a
row's capital, so no row carries the flag.
Buy-order sales, required inputs and build materials walk
the saved top 50 orders per type and side; a leg those orders do not cover gets the strong
`INSUFFICIENT_DEPTH` flag. A sell-order listing walks nothing: every unit is valued at the cheapest
ask, so it never raises that flag. Every row carries a queue-aware estimated fill time
(`days_to_fill`: the units already listed at the cheapest ask plus the listed quantity, against the
share of the daily volume bought from sell orders). That share is measured per item from trade
prices: the price fetchers add a sample of each offer type's buy and sell price to `price_days`
every run, and the daily history run reads where each day's average trade price sits between that
day's mean buy and sell price (`measureSellOrderShare` in `server/src/fetchers/esi-history.ts`).
An item with fewer than 7 usable days in the 28-day window keeps the 0.5 prior. The ISK/hour cap
uses the same share for a sell-order listing and the rest of the volume for a sale into buy orders.
The opt-in realistic-patient mode discounts sell-order valuations by fill time
and relist fees. The quality flags are defined on the methodology page (`web/lp/about.html`).

The methodology page is layered for players: each section opens with a one or two sentence summary,
the long detail sits in `<details>` blocks, and the three sections on running the site (refresh
cadence, loading and diagnostics, API and health) come last. Two rules keep its links working, and
`server/test/about-page.test.ts` checks both: the flag table is never inside a detail block, and no
element inside a detail block carries an `id`, so a link never lands in a closed block.
`web/lp/about.js` adds the button that opens or closes every block, marks the section being read in
the contents list, and folds that list away below 900px; the page reads the same without it.

## Docker And Portainer

The app runs as a single Compose service on port `3004`:

```bash
docker compose up -d --build
docker compose logs -f eve-lp
```

The stack mounts `data/`, `backups/`, and `logs/` from the host. Scheduler events are written as
JSON lines to `logs/scheduler.log` and to container stdout. The runtime image includes `curl`,
`jq`, `ps`, `ss`, and `sqlite3` for container-side debugging. Portainer deployment steps and
reverse-proxy notes are in [`docs/PORTAINER.md`](docs/PORTAINER.md); storage/retention bounds are
in [`docs/RETENTION.md`](docs/RETENTION.md).

## Deployment Notes (reference setup)

The reference deployment puts Cloudflare in front of an nginx reverse proxy that forwards to the
Node process on `127.0.0.1:3004`. These pieces are optional (the app runs fine directly on
`:3004`), but the repo ships the real config as a worked example:

- `deploy/nginx/eve.conf`: the nginx server block (TLS, real-IP restore behind Cloudflare,
  path allowlist). Replace `eve.ayokei.to` with your own hostname.
- `infra/cf-cache-ruleset.json` + `scripts/cf-ruleset.mjs`: versioned Cloudflare cache rules with
  `pull` / `diff` / `apply`. See [`docs/CLOUDFLARE.md`](docs/CLOUDFLARE.md).
- `scripts/deploy.sh` (`npm run deploy`): rebuilds the image, waits for the container to report
  healthy, then purges the Cloudflare edge from inside the fresh container. The zone-wide purge is
  load-bearing because the HTML app shells are edge-cached.

Cloudflare is entirely optional: leave `CF_ZONE_ID` / `CF_API_TOKEN` blank and every purge path
no-ops cleanly.

## Data Sources & Attribution

- Live game, market, and loyalty-point data comes from the public **EVE Swagger Interface (ESI)**.
- Static type/universe data comes from the official **EVE Online JSON Lines SDE** published by
  Fenris Creations (formerly CCP Games) at `developers.eveonline.com`.
- Mission and epic-arc reference data was assembled from community sources (chruker's EVE
  database and the [EVE University wiki](https://wiki.eveuniversity.org/)) and normalized into the
  seed files under `data/missions/`.
- The Anomic-burners guide content is credited to the **BEARS** community.

EVE Online and the EVE logo are trademarks of Fenris Creations (formerly CCP Games). All related
intellectual property (artwork, screenshots, characters, storylines, and world facts) belongs to
Fenris Creations. This is an unofficial fan project and is **not affiliated with or endorsed by
Fenris Creations**, which is in no way responsible for its content or functioning.

## License

Licensed under the **GNU General Public License v3.0**. See [`LICENSE`](LICENSE) for the full text.

Copyright © 2026 AyoKeito.
