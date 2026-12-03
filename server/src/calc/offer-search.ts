import type { OfferCalc } from "./offer-types.js";

// ---------------------------------------------------------------------------
// Offer search, one definition for both list paths.
//
// The cached path matches with SQLite FTS5 (offer_search_fts, unicode61 tokenizer,
// prefix queries over the offer_name and product_names columns); the live path has no
// FTS and matches in JS. Both build their terms with `searchTokens` and read the same
// text (offer_name plus `offerProductNames`), so "mid-grade crystal", "mid grade crystal" and
// "Mid-Grade Crystal" find the same rows whichever path answers.
// ---------------------------------------------------------------------------

/**
 * Splits text the way the FTS5 unicode61 tokenizer does: runs of letters, digits and
 * private-use characters are tokens and every other character (spaces, hyphens,
 * apostrophes, underscores) separates them. Case and diacritics are folded, as
 * unicode61 does by default.
 */
export function searchTokens(text: string): string[] {
  return text
    .normalize("NFD")
    .replace(/\p{Mn}/gu, "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}\p{Co}]+/u)
    .filter(Boolean);
}

/** FTS5 MATCH expression for a search string: every term as a prefix query, implicitly
 * ANDed. Null when the string has no tokens (then neither path filters). */
export function ftsPrefixQuery(search: string): string | null {
  const terms = searchTokens(search);
  if (terms.length === 0) return null;
  return terms.map((term) => `"${term}"*`).join(" ");
}

/** The product_names text the FTS index stores for a row. */
export function offerProductNames(row: Pick<OfferCalc, "products" | "sales_targets">): string {
  return [
    ...row.products.map((product) => product.type_name),
    ...row.sales_targets.map((target) => target.name),
    ...row.sales_targets.map((target) => target.source_name)
  ].join(" ");
}

/** The row fields the search reads. */
export type SearchableOffer = Pick<OfferCalc, "offer_name" | "products" | "sales_targets">;

/**
 * JS twin of the FTS match as a row predicate: every search term must be a prefix of some token
 * of the offer name or the product names. The search is tokenized once, here, so build one
 * predicate per list: the live path checks about 31,000 rows, and tokenizing an 8 KB search for
 * each of them took 1.6 s on a production copy.
 */
export function searchMatcher(search: string): (row: SearchableOffer) => boolean {
  const terms = searchTokens(search);
  if (terms.length === 0) return () => true;
  return (row) => {
    const tokens = searchTokens(`${row.offer_name} ${offerProductNames(row)}`);
    return terms.every((term) => tokens.some((token) => token.startsWith(term)));
  };
}

/** searchMatcher for one row. Tokenizes the search on every call: use searchMatcher for a list. */
export function offerMatchesSearch(row: SearchableOffer, search: string): boolean {
  return searchMatcher(search)(row);
}
