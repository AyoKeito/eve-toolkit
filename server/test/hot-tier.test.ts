import assert from "node:assert/strict";
import test from "node:test";
import {
  hotTierListSize,
  hotTierLists,
  hotTierTypeBudget,
  rankHotTierTypes,
  rowPriceTypeIds,
  type MaterializedList
} from "../src/calc/hot-tier.js";
import { materializedSorts100, materializedSortsDeep } from "../src/lib/response-materialize.js";

const line = (typeId: number) => ({ type_id: typeId });

test("rowPriceTypeIds lists sold, instant-sold, required and build types", () => {
  const row = {
    sales_targets: [line(31_718)],
    instant_targets: [line(31_718), line(31_719)],
    input_lines: [line(16_272)],
    build_lines: [line(34), line(35)]
  } as unknown as Parameters<typeof rowPriceTypeIds>[0];
  assert.deepEqual(rowPriceTypeIds(row), [31_718, 31_718, 31_719, 16_272, 34, 35]);
});

test("rankHotTierTypes covers every list's first rows before any list's deeper rows", () => {
  // Offer id = 10 * position + list; each offer prices one type with the same id as the offer.
  const iskPerLp = [11, 21, 31, 41];
  const volume = [12, 22];
  const lp = [13];
  const ranked = rankHotTierTypes([iskPerLp, volume, lp], (offerId) => [offerId], new Set([11, 12, 13, 21, 22, 31, 41]), 100);
  assert.deepEqual(ranked, [11, 12, 13, 21, 22, 31, 41]);
});

test("rankHotTierTypes counts a shared type once, skips types without market orders, and stops at the budget", () => {
  const types: Record<number, number[]> = {
    // Offer 1: Caldari Navy Ballistic Control System, needs a Ballistic Control System II and a
    // tag that only trades on contracts (no market orders).
    1: [31_928, 22_291, 17_202],
    // Offer 2 needs the same Ballistic Control System II.
    2: [31_929, 22_291],
    3: [31_930]
  };
  const marketTypes = new Set([31_928, 22_291, 31_929, 31_930]);
  assert.deepEqual(rankHotTierTypes([[1, 2, 3]], (offerId) => types[offerId]!, marketTypes, 100), [31_928, 22_291, 31_929, 31_930]);
  assert.deepEqual(rankHotTierTypes([[1, 2, 3]], (offerId) => types[offerId]!, marketTypes, 3), [31_928, 22_291, 31_929]);
});

test("hot tier budget fits the first page of every materialized sort", () => {
  // Measured on a production copy (2026-12-08): the market types behind the top 100 rows of the
  // nine n=100 sorts are 485 distinct types (448 before the LP/day sort was added). The budget
  // must hold them.
  assert.equal(materializedSorts100.length, 9);
  assert.equal(new Set(materializedSorts100).size, 9);
  assert.ok(materializedSortsDeep.every((sortBy) => materializedSorts100.includes(sortBy)));
  assert.equal(hotTierListSize, 100);
  assert.ok(hotTierTypeBudget >= 485);
});

test("hot tier is ranked from the n=100 lists only, so the deep API-only lists do not take its budget", () => {
  // What materializeCanonicalResponses reports, in its call order: n=100 for all nine sorts,
  // then n=200 and n=500 for the four deep sorts. Offer 1 heads every first page; offer 2 only
  // appears from row 101 of the deep lists.
  const materialized: MaterializedList[] = [];
  for (const sortBy of materializedSorts100) materialized.push({ sortBy, n: 100, offerIds: [1] });
  for (const n of [200, 500]) {
    for (const sortBy of materializedSortsDeep) materialized.push({ sortBy, n, offerIds: [1, 2] });
  }
  const lists = hotTierLists(materialized);
  assert.equal(lists.length, materializedSorts100.length);
  assert.deepEqual(lists, materializedSorts100.map(() => [1]));

  // Offer 1 sells a Caldari Navy Ballistic Control System; offer 2 a Republic Fleet Gyrostabilizer.
  const types: Record<number, number[]> = { 1: [31_928], 2: [31_942] };
  assert.deepEqual(rankHotTierTypes(lists, (offerId) => types[offerId]!, new Set([31_928, 31_942]), hotTierTypeBudget), [31_928]);
});

test("hot tier refuses to rank when a materialized sort's first page is missing", () => {
  const materialized: MaterializedList[] = materializedSorts100
    .filter((sortBy) => sortBy !== "volume")
    .map((sortBy) => ({ sortBy, n: 100, offerIds: [1] }));
  materialized.push({ sortBy: "volume", n: 500, offerIds: [1] });
  assert.throws(() => hotTierLists(materialized), /no materialized n=100 list for sort volume/);
});
