import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { migrate, type Db } from "../src/db.js";
import { contractUpsertChunkRows, denormalizeItems, fetchContracts } from "../src/fetchers/esi-contracts.js";
import { readComputeDirty } from "../src/lib/compute-generation.js";
import { enableMockTimers } from "./test-output.js";

const testAppUrl = "https://app.example.test";

function futureIso(days: number): string {
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
}

interface MockState {
  listing: Array<Record<string, unknown>>;
  items: Map<number, Array<Record<string, unknown>> | 404 | 500>;
  listingCalls: number;
  itemsCalls: number;
}

/** Listing responses use an already-expired Expires header so every cycle
 * refetches (prod aligns the 30-min header with the 30-min cron instead). */
function installMockFetch(state: MockState): () => void {
  const originalFetch = globalThis.fetch;
  const originalContactEmail = process.env.CONTACT_EMAIL;
  const originalAppUrl = process.env.APP_URL;
  const originalSaturation = process.env.CONTRACT_SATURATION_ENABLED;
  process.env.CONTACT_EMAIL = "tests@example.com";
  process.env.APP_URL = testAppUrl;
  // This suite mocks only The Forge listing; keep the scan price-regions-only so the default
  // warzone saturation regions aren't paged (they have their own coverage in fits-api.test.ts).
  process.env.CONTRACT_SATURATION_ENABLED = "false";

  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    const headers = {
      expires: new Date(Date.now() - 1000).toUTCString(),
      "x-pages": "1"
    };
    const listingMatch = url.match(/\/contracts\/public\/10000002\//);
    if (listingMatch) {
      state.listingCalls += 1;
      return new Response(JSON.stringify(state.listing), { status: 200, headers });
    }
    const itemsMatch = url.match(/\/contracts\/public\/items\/(\d+)\//);
    if (itemsMatch) {
      state.itemsCalls += 1;
      const contractId = Number(itemsMatch[1]);
      const items = state.items.get(contractId);
      if (items === 500) {
        return new Response(JSON.stringify({ error: "internal" }), { status: 500, headers });
      }
      if (items === undefined || items === 404) {
        return new Response(JSON.stringify({ error: "contract not found" }), { status: 404, headers });
      }
      return new Response(JSON.stringify(items), { status: 200, headers });
    }
    throw new Error(`unexpected URL in mock fetch: ${url}`);
  }) as typeof fetch;

  return () => {
    globalThis.fetch = originalFetch;
    if (originalContactEmail === undefined) delete process.env.CONTACT_EMAIL;
    else process.env.CONTACT_EMAIL = originalContactEmail;
    if (originalAppUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = originalAppUrl;
    if (originalSaturation === undefined) delete process.env.CONTRACT_SATURATION_ENABLED;
    else process.env.CONTRACT_SATURATION_ENABLED = originalSaturation;
  };
}

function contractRow(db: Db, contractId: number): Record<string, unknown> | undefined {
  return db.prepare("SELECT * FROM contracts WHERE contract_id=?").get(contractId) as Record<string, unknown> | undefined;
}

test("denormalizeItems applies the single-type bundle rule", () => {
  // Two copies of the same BPC in one contract: a quantity-2 ask.
  const bundle = denormalizeItems([
    { is_included: true, is_blueprint_copy: true, quantity: 1, record_id: 1, runs: 1, type_id: 57144 },
    { is_included: true, is_blueprint_copy: true, quantity: 1, record_id: 2, runs: 1, type_id: 57144 }
  ]);
  assert.deepEqual(bundle, { hasExcluded: false, singleType: { typeId: 57144, quantity: 2, isBpc: true, runs: 1 } });

  // Mixed types: not a single-type ask.
  assert.equal(denormalizeItems([
    { is_included: true, quantity: 1, record_id: 1, type_id: 100 },
    { is_included: true, quantity: 1, record_id: 2, type_id: 200 }
  ]).singleType, null);

  // BPC lines disagreeing on runs: skipped (unit price would be meaningless).
  assert.equal(denormalizeItems([
    { is_included: true, is_blueprint_copy: true, quantity: 1, record_id: 1, runs: 1, type_id: 100 },
    { is_included: true, is_blueprint_copy: true, quantity: 1, record_id: 2, runs: 10, type_id: 100 }
  ]).singleType, null);

  // Wanted items (is_included false) flag the contract as a trade, not an ask.
  const trade = denormalizeItems([
    { is_included: true, quantity: 1, record_id: 1, type_id: 100 },
    { is_included: false, quantity: 1, record_id: 2, type_id: 300 }
  ]);
  assert.equal(trade.hasExcluded, true);
  assert.equal(trade.singleType?.typeId, 100);
});

test("fetchContracts ingests a region, fetches items once, detects disappearances, prices the rollup", async () => {
  const db = new Database(":memory:");
  migrate(db);

  const state: MockState = {
    listing: [
      { contract_id: 101, type: "item_exchange", price: 2_000_000_000, date_issued: futureIso(-7), date_expired: futureIso(7) },
      { contract_id: 102, type: "item_exchange", price: 500_000, date_issued: futureIso(-7), date_expired: futureIso(7) },
      { contract_id: 103, type: "courier", price: 0, date_issued: futureIso(-7), date_expired: futureIso(7) },
      { contract_id: 104, type: "auction", price: 1_000_000, date_issued: futureIso(-7), date_expired: futureIso(7) },
      { contract_id: 105, type: "item_exchange", price: 1_000, date_issued: futureIso(-7), date_expired: futureIso(7) },
      { contract_id: 106, type: "item_exchange", price: 100, date_issued: futureIso(-7), date_expired: futureIso(7) },
      { contract_id: 107, type: "item_exchange", price: 110, date_issued: futureIso(-7), date_expired: futureIso(7) },
      { contract_id: 108, type: "item_exchange", price: 777, date_issued: futureIso(-7), date_expired: futureIso(7) }
    ],
    items: new Map<number, Array<Record<string, unknown>> | 404 | 500>([
      [
        101,
        [
          { is_included: true, is_blueprint_copy: true, quantity: 1, record_id: 11, runs: 1, type_id: 500 },
          { is_included: true, is_blueprint_copy: true, quantity: 1, record_id: 12, runs: 1, type_id: 500 }
        ]
      ],
      [102, [
        { is_included: true, quantity: 1, record_id: 21, type_id: 600 },
        { is_included: false, quantity: 1, record_id: 22, type_id: 700 }
      ]],
      [105, 404],
      [106, [{ is_included: true, quantity: 1, record_id: 61, type_id: 800 }]],
      [107, [{ is_included: true, quantity: 1, record_id: 71, type_id: 800 }]],
      [108, 500]
    ]),
    listingCalls: 0,
    itemsCalls: 0
  };
  const restore = installMockFetch(state);

  try {
    const summary = await fetchContracts(db);

    assert.equal(summary.contracts_listed, 7); // courier dropped at ingest
    assert.equal(summary.new_contracts, 7);
    assert.equal(summary.items_fetched, 4);
    assert.equal(summary.items_vanished, 1);
    assert.equal(summary.items_failed, 1, "persistent 500 is tolerated, not fatal");
    assert.equal(summary.priced_types, 1);

    const failed = contractRow(db, 108);
    assert.ok(failed);
    assert.equal(failed.items_fetched, 0, "failed contract left pending for retry");

    assert.equal(contractRow(db, 103), undefined);

    const bundle = contractRow(db, 101);
    assert.ok(bundle);
    assert.equal(bundle.single_item_type_id, 500);
    assert.equal(bundle.single_item_quantity, 2);
    assert.equal(bundle.single_item_is_bpc, 1);
    assert.equal(bundle.items_fetched, 1);

    const trade = contractRow(db, 102);
    assert.ok(trade);
    assert.equal(trade.has_excluded_items, 1);

    const auction = contractRow(db, 104);
    assert.ok(auction);
    assert.equal(auction.items_fetched, 0, "auction items must not be fetched in v1");

    const vanished = contractRow(db, 105);
    assert.ok(vanished);
    assert.notEqual(vanished.gone_at, null);
    assert.equal(vanished.gone_before_expiry, 1);
    assert.equal(vanished.items_fetched, 1, "vanished contracts must not be retried");

    // Two same-type asks (106, 107) publish; the lone BPC bundle (type 500) stays below the floor.
    const priced = db.prepare("SELECT * FROM contract_prices WHERE type_id=800").get() as Record<string, unknown>;
    assert.ok(priced);
    assert.equal(priced.ask_count, 2);
    assert.equal(priced.ask_min, 100);
    const loneBpc = db.prepare("SELECT COUNT(*) AS n FROM contract_prices WHERE type_id=500").get() as { n: number };
    assert.equal(loneBpc.n, 0);

    // Items responses bypass esi_cache (store: false); the listing page is cacheable.
    const itemsCached = db
      .prepare("SELECT COUNT(*) AS n FROM esi_cache WHERE cache_key LIKE '%/contracts/public/items/%'")
      .get() as { n: number };
    assert.equal(itemsCached.n, 0);

    // Cycle 2: contract 101 sold (missing from the listing) — marked gone; fetched
    // items are never refetched; the previously failed contract 108 is retried.
    state.listing = state.listing.filter((row) => row.contract_id !== 101);
    state.items.set(108, [{ is_included: true, quantity: 1, record_id: 81, type_id: 900 }]);
    const itemsCallsAfterFirstCycle = state.itemsCalls;
    const second = await fetchContracts(db);

    assert.equal(second.new_contracts, 0);
    assert.equal(second.gone_marked, 1);
    assert.equal(second.items_fetched, 1, "retry of the failed contract succeeds");
    assert.equal(second.items_failed, 0);
    assert.equal(state.itemsCalls, itemsCallsAfterFirstCycle + 1, "only the failed contract is refetched");

    const sold = contractRow(db, 101);
    assert.ok(sold);
    assert.notEqual(sold.gone_at, null);
    assert.equal(sold.gone_before_expiry, 1, "vanished a week before expiry: likely sold");
  } finally {
    restore();
    db.close();
  }
});

// -- the listing upsert, in chunks with a turn of the event loop between them --

const previousRunAt = "2026-12-03T13:00:11.544Z";
const vanishedId = 238346639;
const stillListedId = 238346640;
const newIds = [238400001, 238400002, 238400003, 238400004, 238400005, 238400006];

/** A public contract as ESI lists it under /contracts/public/10000002/, with every field it sends. */
function listedContract(contractId: number, price: number): Record<string, unknown> {
  return {
    collateral: 0,
    contract_id: contractId,
    date_expired: futureIso(14),
    date_issued: futureIso(-16),
    days_to_complete: 0,
    end_location_id: 60003760,
    for_corporation: false,
    issuer_corporation_id: 98712345,
    issuer_id: 2118765432,
    price,
    reward: 0,
    start_location_id: 60003760,
    title: "",
    type: "item_exchange",
    volume: 10
  };
}

function contractItem(recordId: number, typeId: number): Record<string, unknown> {
  return { is_included: true, item_id: 1_049_000_000_000 + recordId, quantity: 1, record_id: recordId, type_id: typeId };
}

/**
 * The Forge as the previous run left it: two active item_exchange asks for type 800 (110 and
 * 100 ISK) with their items and denormalized columns, and the contract_prices row they produced.
 * Contract 238346639 has left the new listing; 238346640 is still on it.
 */
function seededContractsDb(): Db {
  const db = new Database(":memory:");
  migrate(db);
  const insert = db.prepare(`
    INSERT INTO contracts(
      contract_id, region_id, contract_type, price, date_issued, date_expired, start_location_id,
      first_seen_at, last_seen_at, items_fetched, single_item_type_id, single_item_quantity,
      single_item_is_bpc, has_excluded_items
    )
    VALUES (?, 10000002, 'item_exchange', ?, ?, ?, 60003760, '2026-11-20T13:00:10.274Z', ?, 1, 800, 1, 0, 0)
  `);
  insert.run(vanishedId, 100, futureIso(-20), futureIso(10), previousRunAt);
  insert.run(stillListedId, 110, futureIso(-20), futureIso(10), previousRunAt);
  const insertItem = db.prepare(
    "INSERT INTO contract_items(contract_id, record_id, type_id, quantity, is_included, is_blueprint_copy) VALUES (?, ?, 800, 1, 1, 0)"
  );
  insertItem.run(vanishedId, 5_275_430_000);
  insertItem.run(stillListedId, 5_275_430_619);
  db.prepare(
    "INSERT INTO contract_prices(type_id, ask_count, ask_min, ask_median, is_bpc, runs_modal, updated_at) VALUES (800, 2, 100, 105, 0, NULL, ?)"
  ).run(previousRunAt);
  return db;
}

/**
 * Today's listing: 238346640 still listed, six new asks. Two more for type 800 (120, 130), two
 * for type 801, one gone before its items were read (404), and a lone ask for type 802.
 */
function forgeListingState(): MockState {
  return {
    listing: [
      listedContract(stillListedId, 110),
      listedContract(238400001, 120),
      listedContract(238400002, 130),
      listedContract(238400003, 45_000_000),
      listedContract(238400004, 47_500_000),
      listedContract(238400005, 9_999),
      listedContract(238400006, 2_500_000_000)
    ],
    items: new Map<number, Array<Record<string, unknown>> | 404 | 500>([
      [238400001, [contractItem(5_280_000_001, 800)]],
      [238400002, [contractItem(5_280_000_002, 800)]],
      [238400003, [contractItem(5_280_000_003, 801)]],
      [238400004, [contractItem(5_280_000_004, 801)]],
      [238400005, 404],
      [238400006, [contractItem(5_280_000_006, 802)]]
    ]),
    listingCalls: 0,
    itemsCalls: 0
  };
}

/** Calls `read` once per turn of the event loop (each setImmediate) until stop(). */
function sampleEachTurn<T>(read: () => T): { samples: T[]; stop: () => void } {
  const samples: T[] = [];
  let sampling = true;
  const tick = (): void => {
    if (!sampling) return;
    samples.push(read());
    setImmediate(tick);
  };
  setImmediate(tick);
  return { samples, stop: () => (sampling = false) };
}

function contractPrice800(db: Db): unknown {
  return db.prepare("SELECT ask_count, ask_min, updated_at FROM contract_prices WHERE type_id=800").get();
}

test("fetchContracts upserts the listing in chunks with turns between them, then marks gone, then rebuilds prices", async () => {
  assert.equal(contractUpsertChunkRows, 5000);
  const db = seededContractsDb();
  const restore = installMockFetch(forgeListingState());
  // Each answer takes a turn of the event loop, as a network answer does, so the sampler also
  // runs while the items are read.
  const answer = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    await new Promise((resolve) => setImmediate(resolve));
    return answer(input, init);
  }) as typeof fetch;
  const listedIds = [stillListedId, ...newIds];
  const upserted = db
    .prepare(`SELECT COUNT(*) FROM contracts WHERE last_seen_at > ? AND contract_id IN (${listedIds.join(", ")})`)
    .pluck();
  const goneAt = db.prepare("SELECT gone_at FROM contracts WHERE contract_id=?").pluck();
  const sampler = sampleEachTurn(() => ({
    upserted: upserted.get(previousRunAt) as number,
    vanishedGone: goneAt.get(vanishedId) !== null,
    price800: contractPrice800(db)
  }));
  try {
    const summary = await fetchContracts(db, { upsertChunkRows: 2 });
    sampler.stop();
    assert.deepEqual(summary, {
      contracts_listed: 7,
      new_contracts: 6,
      gone_marked: 1,
      items_fetched: 5,
      items_vanished: 1,
      items_failed: 0,
      priced_types: 2
    });

    // 7 listed contracts are 4 chunks of 2; a request could run after each of the first three.
    const partial = sampler.samples.filter((sample) => sample.upserted > 0 && sample.upserted < listedIds.length);
    assert.deepEqual([...new Set(partial.map((sample) => sample.upserted))], [2, 4, 6]);
    // The contract that left the listing stays active until every chunk has committed.
    assert.ok(sampler.samples.some((sample) => sample.upserted === listedIds.length && !sample.vanishedGone));
    for (const sample of sampler.samples) {
      if (sample.vanishedGone) assert.equal(sample.upserted, listedIds.length, "marked gone before the last chunk");
    }
    assert.ok(sampler.samples.some((sample) => sample.vanishedGone), "the run went on to read items after marking gone");
    // contract_prices is rebuilt once, after the whole write: no turn of the run saw it change.
    for (const sample of sampler.samples) assert.deepEqual(sample.price800, { ask_count: 2, ask_min: 100, updated_at: previousRunAt });
    assert.notEqual(goneAt.get(vanishedId), null);
    const rebuilt = contractPrice800(db) as { ask_count: number; ask_min: number; updated_at: string };
    assert.deepEqual({ ask_count: rebuilt.ask_count, ask_min: rebuilt.ask_min }, { ask_count: 3, ask_min: 110 });
    assert.notEqual(rebuilt.updated_at, previousRunAt);
  } finally {
    sampler.stop();
    restore();
    db.close();
  }
});

test("fetchContracts stores the same rows whether the listing is upserted in chunks or in one transaction", async (t) => {
  // One clock for both runs, so first_seen_at, last_seen_at, gone_at and updated_at match too.
  enableMockTimers(t, { apis: ["Date"], now: Date.parse("2026-12-04T13:07:30.000Z") });
  const run = async (db: Db, upsertChunkRows?: number) => {
    const restore = installMockFetch(forgeListingState());
    try {
      return await fetchContracts(db, upsertChunkRows === undefined ? {} : { upsertChunkRows });
    } finally {
      restore();
    }
  };
  const stored = (db: Db) => ({
    contracts: db.prepare("SELECT * FROM contracts ORDER BY contract_id").all(),
    items: db.prepare("SELECT * FROM contract_items ORDER BY contract_id, record_id").all(),
    prices: db.prepare("SELECT * FROM contract_prices ORDER BY type_id").all()
  });
  const chunked = seededContractsDb();
  const whole = seededContractsDb();
  try {
    const chunkedSummary = await run(chunked, 2);
    const wholeSummary = await run(whole);
    assert.deepEqual(chunkedSummary, wholeSummary);
    const rows = stored(chunked);
    assert.deepEqual(rows, stored(whole));
    assert.equal(rows.contracts.length, 8);
    assert.equal((rows.contracts as Array<{ gone_at: string | null }>).filter((row) => row.gone_at !== null).length, 2);
  } finally {
    chunked.close();
    whole.close();
  }
});

test("fetchContracts that fails in a middle chunk keeps the chunks before it, marks nothing gone, and the next run repairs it", async () => {
  const db = seededContractsDb();
  // A write error in the second chunk, as SQLite would raise one.
  db.exec(`
    CREATE TRIGGER fail_one_contract BEFORE INSERT ON contracts WHEN NEW.contract_id = 238400003
    BEGIN SELECT RAISE(ABORT, 'injected write failure'); END
  `);
  const state = forgeListingState();
  const restore = installMockFetch(state);
  try {
    await assert.rejects(fetchContracts(db, { upsertChunkRows: 2 }), /injected write failure/);

    // Chunk 1 (238346640, 238400001) is committed; chunk 2 rolled back as a whole; 3 and 4 never ran.
    assert.ok(contractRow(db, 238400001));
    assert.ok(String(contractRow(db, stillListedId)?.last_seen_at) > previousRunAt);
    for (const contractId of [238400002, 238400003, 238400004, 238400005, 238400006]) {
      assert.equal(contractRow(db, contractId), undefined, `contract ${contractId}`);
    }
    // Nothing is marked gone and no items are read: the run ended at the failing chunk.
    assert.equal(contractRow(db, vanishedId)?.gone_at, null);
    assert.equal(state.itemsCalls, 0);
    assert.deepEqual(contractPrice800(db), { ask_count: 2, ask_min: 100, updated_at: previousRunAt });
    const status = db.prepare("SELECT last_success, last_error_msg FROM fetcher_status WHERE name='esi-contracts'").get() as {
      last_success: string | null;
      last_error_msg: string | null;
    };
    assert.equal(status.last_success, null);
    assert.match(status.last_error_msg ?? "", /injected write failure/);
    // Chunk 1 changed rows calc reads, so the failed run marks compute dirty.
    assert.equal(readComputeDirty(db)?.seq, 1);

    db.exec("DROP TRIGGER fail_one_contract");
    const summary = await fetchContracts(db, { upsertChunkRows: 2 });
    // 238400001 was stored by the failed run, so five are new now.
    assert.equal(summary.new_contracts, 5);
    assert.equal(summary.gone_marked, 1);
    assert.equal(summary.items_fetched, 5);
    assert.notEqual(contractRow(db, vanishedId)?.gone_at, null);
    assert.equal((contractPrice800(db) as { ask_count: number }).ask_count, 3);
  } finally {
    restore();
    db.close();
  }
});

test("fetchContracts refuses an upsert chunk size that is not a positive integer", async () => {
  const db = new Database(":memory:");
  migrate(db);
  const restore = installMockFetch(forgeListingState());
  const requests: string[] = [];
  globalThis.fetch = (async (input: unknown) => {
    requests.push(String(input));
    throw new Error("no request expected");
  }) as typeof fetch;
  try {
    for (const upsertChunkRows of [0, -5, 1.5, Number.NaN]) {
      await assert.rejects(fetchContracts(db, { upsertChunkRows }), /upsertChunkRows must be a positive integer/);
    }
    assert.deepEqual(requests, []);
    assert.equal(db.prepare("SELECT COUNT(*) FROM fetcher_status").pluck().get(), 0, "no run was started");
  } finally {
    restore();
    db.close();
  }
});
