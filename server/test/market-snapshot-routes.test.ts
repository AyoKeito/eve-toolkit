import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import Fastify from "fastify";
import { registerCorpRoutes } from "../src/api/corp.js";
import { registerOfferRoutes } from "../src/api/offers.js";
import { marketSnapshotIsFresh, MarketSnapshotWarmer, registerMarketSnapshotWarmer } from "../src/calc/market-snapshot.js";
import { recomputeAndPersist } from "../src/calc/offer-persist.js";
import { createLiveComputeBudget } from "../src/lib/client-budget.js";
import { clearResponseCaches } from "../src/lib/response-cache.js";
import type { Db } from "../src/db.js";
import { bumpSnapshotDataVersion } from "../src/lib/compute-generation.js";
import { fixtureDatabaseFile } from "./recompute-fixture.js";

/*
 * The routes that compute on the HTTP thread from the market snapshot await ensureMarketSnapshot
 * first. With a warmer registered (index.ts), a stale snapshot is then rebuilt in slices on the
 * warmer's own connection while the request waits, instead of in one synchronous build of about a
 * second inside the request (getMarketSnapshot). The warmer logs each build it finishes, and a
 * synchronous build logs nothing to it, so its log tells the two apart.
 */

for (const committedAfterBuild of [false, true]) {
  test(
    committedAfterBuild
      ? "a request that waited for a snapshot build prices from that build even when a fetcher commits before it computes, instead of building again on the HTTP thread"
      : "an uncached list, CSV, offer detail and corporation list wait for the sliced snapshot build instead of building it on the HTTP thread",
    () => routesAfterDataChange(committedAfterBuild)
  );
}

async function routesAfterDataChange(committedAfterBuild: boolean): Promise<void> {
  const fixture = fixtureDatabaseFile();
  const { db, dbPath } = fixture;
  const app = Fastify();
  const builds: string[] = [];
  const warmer = new MarketSnapshotWarmer({
    db,
    dbPath,
    sliceMs: 0,
    logger: {
      info: (_details, message) => {
        builds.push(message);
        // The build is installed and the waiting request has not resumed yet.
        if (committedAfterBuild) bumpSnapshotDataVersion(db);
      },
      error: (details) => assert.fail(String(details.err))
    }
  });
  try {
    // Stored calc rows and materialized bodies, as after a compute: the queries below are not among them.
    recomputeAndPersist(db, { trigger: "test" });
    const budget = createLiveComputeBudget();
    await registerOfferRoutes(app, db, budget);
    await registerCorpRoutes(app, db, budget);
    registerMarketSnapshotWarmer(db, warmer);
    const offerId = db.prepare("SELECT offer_id FROM calc ORDER BY offer_id LIMIT 1").pluck().get() as number;
    const corpId = db.prepare("SELECT corp_id FROM calc ORDER BY corp_id LIMIT 1").pluck().get() as number;

    for (const url of ["/api/offers/top?n=7&sortBy=roi", "/api/offers/top.csv?n=7&sortBy=roi", `/api/offers/${offerId}`, `/api/corp/${corpId}`]) {
      // A fetcher committed: the snapshot no longer matches the data.
      bumpSnapshotDataVersion(db);
      assert.equal(marketSnapshotIsFresh(db), false);
      const buildsBefore = builds.length;
      const response = await app.inject(url);
      assert.equal(response.statusCode, 200, `${url}: ${response.body.slice(0, 200)}`);
      assert.deepEqual(builds.slice(buildsBefore), ["market snapshot built off the request path"], `${url} waited for the warmer's build`);
      // A synchronous build in the request would have installed a snapshot of the newest data.
      assert.equal(marketSnapshotIsFresh(db), !committedAfterBuild, `${url} built no snapshot of its own`);
    }
  } finally {
    await app.close();
    warmer.close();
    fixture.cleanup();
  }
}

test("a snapshot build whose first read throws leaves its connection out of the transaction: the next request builds the snapshot and answers", async () => {
  const fixture = fixtureDatabaseFile();
  const { db, dbPath } = fixture;
  const app = Fastify();
  let reader: Db | null = null;
  let failNextRead = true;
  const warmer = new MarketSnapshotWarmer({
    db,
    dbPath,
    sliceMs: 0,
    logger: { info: () => undefined, error: () => undefined },
    // The warmer's read-only connection, whose first statement fails once the way a read does
    // when another connection holds a lock (better-sqlite3 throws SQLITE_BUSY).
    openReader: (path) => {
      const connection = new Database(path, { readonly: true, fileMustExist: true });
      const prepare = connection.prepare.bind(connection);
      connection.prepare = ((sql: string) => {
        if (failNextRead) {
          failNextRead = false;
          throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
        }
        return prepare(sql);
      }) as typeof connection.prepare;
      reader = connection;
      return connection;
    }
  });
  try {
    recomputeAndPersist(db, { trigger: "test" });
    await registerOfferRoutes(app, db, createLiveComputeBudget());
    registerMarketSnapshotWarmer(db, warmer);
    bumpSnapshotDataVersion(db);
    // The list cache is per process, and the tests above filled it for their URLs.
    clearResponseCaches();
    const url = "/api/offers/top?n=9&sortBy=patient";

    const failed = await app.inject(url);
    assert.equal(failed.statusCode, 500);
    assert.equal(failNextRead, false, "the build's first read threw");
    assert.equal((reader as Db | null)?.inTransaction, false, "the failed build ended its read transaction");

    const answered = await app.inject(url);
    assert.equal(answered.statusCode, 200, answered.body.slice(0, 200));
    assert.equal(marketSnapshotIsFresh(db), true);
  } finally {
    await app.close();
    warmer.close();
    fixture.cleanup();
  }
});
