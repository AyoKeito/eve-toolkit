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
 * Price for the quantity the persisted levels do not cover (the phantom tail).
 * - "last": the last consumed level. Walking asks up as a buyer, or bids down as a
 *   seller, that is the worst price seen, so the guess errs against the user.
 * - "lowest": the cheapest consumed level, for a seller who lists against the ask
 *   book. There the last level is the highest ask, often a stale or troll order, and
 *   pricing units nobody has shown demand for at that ask would inflate revenue.
 */
export type PhantomTailPrice = "last" | "lowest";

export function walkOrders(levels: OrderLevel[], requestedQty: number, tailPrice: PhantomTailPrice = "last"): WalkResult {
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
    const anchor =
      tailPrice === "lowest"
        ? consumed.reduce((lowest, order) => (order.price < lowest.price ? order : lowest))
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
 * and filled_qty with the phantom tail at the last level, computed with the same additions
 * in the same order (so the totals are identical), but without building the consumed-order
 * list. The ISK-budget search prices a row's capital with it several times per row.
 */
export function walkCost(levels: OrderLevel[], requestedQty: number): { total: number; filled: number } {
  const qty = isPositiveFinite(requestedQty) ? requestedQty : 0;
  let remaining = qty;
  let total = 0;
  let lastPrice = 0;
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
    lastPrice = level.price;
  }
  // lastPrice stays 0 only when nothing filled, and then walkOrders adds no tail either.
  if (remaining > 0 && lastPrice > 0) total += remaining * lastPrice;
  return { total, filled: qty - remaining };
}
