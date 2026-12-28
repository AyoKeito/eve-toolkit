import { isPositiveFinite } from "./num.js";

export interface OrderLevel {
  price: number;
  qty: number;
  order_id?: number | null;
  location_id?: number | null;
  system_id?: number | null;
  is_jita44?: number | null;
}

export interface ConsumedOrder extends OrderLevel {
  consumed_qty: number;
  value: number;
  is_phantom?: true;
}

export interface WalkResult {
  requested_qty: number;
  filled_qty: number;
  missing_qty: number;
  total_value: number;
  avg_price: number;
  insufficient_depth: boolean;
  orders: ConsumedOrder[];
}

let loggedInvalidBookRow = false;

function logInvalidBookRow(): void {
  if (loggedInvalidBookRow) return;
  loggedInvalidBookRow = true;
  console.warn("Skipping invalid order book row during depth walk");
}

/**
 * How a sell-order listing is valued: every unit at the cheapest ask (owner's decision,
 * 2026-12-04). A seller who lists has to match the cheapest ask to be bought first, so the
 * higher asks behind it are not reachable, and no undercut is subtracted. A listing takes no
 * order from the book, so it has no depth to run out of.
 */
export interface ListingValue {
  /** Units listed. */
  requested_qty: number;
  /** requested_qty x the cheapest ask; null when the type has no ask at all. */
  total_value: number | null;
  /** The cheapest ask, the price of every unit; null when the type has no ask at all. */
  avg_price: number | null;
  /** Always false: nothing is taken from the book. */
  insufficient_depth: false;
  /** Where the price was read from; null when the type has no ask at all. */
  ask: ListingAsk | null;
}

/**
 * The level a listing's price was read from: the cheapest valid saved sell order, or the
 * prices.sell_min or contract-ask level that stands in when no sell order is saved. The stand-in
 * levels have no order, so their order, location and system are null. The level's size is left
 * out: the stand-ins carry a synthetic one (Number.MAX_SAFE_INTEGER), and an order's size is not
 * the listed quantity (requested_qty).
 */
export interface ListingAsk {
  price: number;
  order_id: number | null;
  location_id: number | null;
  system_id: number | null;
  is_jita44: number | null;
}

/**
 * The cheapest valid level of a sell book: the lowest price among the levels with a positive,
 * finite price and quantity, the first of them on a tie. Null when no level is valid.
 */
export function cheapestAsk(levels: OrderLevel[]): OrderLevel | null {
  let cheapest: OrderLevel | null = null;
  for (const level of levels) {
    if (!isPositiveFinite(level.price) || !isPositiveFinite(level.qty)) {
      logInvalidBookRow();
      continue;
    }
    if (cheapest === null || level.price < cheapest.price) cheapest = level;
  }
  return cheapest;
}

/** A listing of `quantity` units against the sell book `levels`, every unit at the cheapest ask. */
export function listingValue(levels: OrderLevel[], quantity: number): ListingValue {
  const qty = isPositiveFinite(quantity) ? quantity : 0;
  const level = cheapestAsk(levels);
  if (level === null) return { requested_qty: qty, total_value: null, avg_price: null, insufficient_depth: false, ask: null };
  return {
    requested_qty: qty,
    total_value: qty * level.price,
    avg_price: level.price,
    insufficient_depth: false,
    ask: {
      price: level.price,
      order_id: level.order_id ?? null,
      location_id: level.location_id ?? null,
      system_id: level.system_id ?? null,
      is_jita44: level.is_jita44 ?? null
    }
  };
}

/** Ordinary books end at the worst price. A Jita-first purchase can end
 * on a cheaper regional ask, so price missing units at the highest ask used. */
type ShortfallPrice = "last" | "highest";

export function walkOrders(
  levels: OrderLevel[],
  requestedQty: number,
  shortfall: ShortfallPrice = "last"
): WalkResult {
  const qty = isPositiveFinite(requestedQty) ? requestedQty : 0;
  let remaining = qty;
  let total = 0;
  const consumed: ConsumedOrder[] = [];

  for (const level of levels) {
    if (remaining <= 0) break;
    if (!isPositiveFinite(level.price) || !isPositiveFinite(level.qty)) {
      logInvalidBookRow();
      continue;
    }
    const take = Math.min(remaining, level.qty);
    if (take <= 0) continue;
    const value = take * level.price;
    total += value;
    remaining -= take;
    consumed.push({ ...level, consumed_qty: take, value });
  }

  let phantomValue = 0;
  if (remaining > 0 && consumed.length > 0) {
    const anchor = shortfall === "highest"
      ? consumed.reduce((a, b) => a.price > b.price ? a : b)
      : consumed[consumed.length - 1]!;
    if (!isPositiveFinite(anchor.price)) {
      logInvalidBookRow();
    } else {
      const value = remaining * anchor.price;
      phantomValue = value;
      total += value;
      consumed.push({
        price: anchor.price,
        qty: remaining,
        order_id: anchor.order_id,
        location_id: anchor.location_id,
        system_id: anchor.system_id,
        is_jita44: anchor.is_jita44,
        consumed_qty: remaining,
        value,
        is_phantom: true
      });
    }
  }

  const filledQty = qty - remaining;
  const realTotal = total - phantomValue;
  return {
    requested_qty: qty,
    filled_qty: filledQty,
    missing_qty: remaining,
    total_value: total,
    avg_price: filledQty > 0 ? realTotal / filledQty : 0,
    insufficient_depth: remaining > 0,
    orders: consumed
  };
}

/**
 * What walking the book for `requestedQty` adds up to: walkOrders(levels, qty) total_value
 * and filled_qty with the same shortfall pricing, computed with the same additions
 * in the same order (so the totals are identical), but without building the consumed-order
 * list. The ISK-budget search prices a row's capital with it several times per row.
 */
export function walkCost(
  levels: OrderLevel[],
  requestedQty: number,
  shortfall: ShortfallPrice = "last"
): { total: number; filled: number } {
  const qty = isPositiveFinite(requestedQty) ? requestedQty : 0;
  let remaining = qty;
  let total = 0;
  let tailPrice = 0;
  for (const level of levels) {
    if (remaining <= 0) break;
    if (!isPositiveFinite(level.price) || !isPositiveFinite(level.qty)) {
      logInvalidBookRow();
      continue;
    }
    const take = Math.min(remaining, level.qty);
    if (take <= 0) continue;
    total += take * level.price;
    remaining -= take;
    tailPrice = shortfall === "highest" ? Math.max(tailPrice, level.price) : level.price;
  }
  // tailPrice stays 0 only when nothing filled, and then walkOrders adds no tail either.
  if (remaining > 0 && tailPrice > 0) total += remaining * tailPrice;
  return { total, filled: qty - remaining };
}
