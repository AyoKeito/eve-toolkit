export interface BudgetParams {
  runs: number;
  lpBudget?: number;
  iskBudget?: number;
}

/** Highest run count any row is computed at. parseOfferQuery caps the `runs` parameter with it too. */
export const MAX_RUNS = 10_000;

/**
 * A row's full capital_required at `runs` runs, or null when a cost leg has no sell
 * orders and the capital cannot be priced. Must never decrease as runs grow.
 */
export type CapitalForRuns = (runs: number) => number | null;

/**
 * Runs for one row. Without a budget: the requested runs. Under an LP and/or ISK budget:
 * the largest run count that fits every given budget, capped at MAX_RUNS; 0 means the
 * row does not fit. An offer that costs no LP is not limited by an LP budget, and a row
 * that needs no ISK is not limited by an ISK budget; a row limited by neither keeps the
 * requested runs. A row whose capital cannot be priced never fits an ISK budget.
 */
export function effectiveRuns(
  lpCostPerRun: number,
  capitalForRuns: CapitalForRuns | null,
  params: Partial<BudgetParams>
): number {
  const requestedRuns = Math.min(MAX_RUNS, Math.max(1, Math.floor(params.runs ?? 1)));
  const { lpBudget, iskBudget } = params;
  if (lpBudget === undefined && iskBudget === undefined) return requestedRuns;

  let maxRuns = MAX_RUNS;
  let constrained = false;
  if (lpBudget !== undefined && lpCostPerRun > 0) {
    maxRuns = Math.min(maxRuns, Math.floor(Math.max(0, lpBudget) / lpCostPerRun));
    constrained = true;
  }
  if (iskBudget !== undefined && capitalForRuns !== null) {
    const perRun = capitalForRuns(1);
    if (perRun === null) return 0;
    if (perRun > 0) {
      maxRuns = largestAffordableRuns(capitalForRuns, Math.max(0, iskBudget), maxRuns, perRun);
      constrained = true;
    }
  }
  return constrained ? Math.max(0, maxRuns) : requestedRuns;
}

/**
 * Largest runs in [0, cap] whose capital fits the budget. Capital grows faster than
 * linearly when a leg walks up a thin book (and slower when ME rounding saves material),
 * so budget / capital(1) is only a first guess. When the guess fits, the run after it is
 * checked; when that does not settle it, a binary search over the monotone capital finds
 * the boundary: 2 capital evaluations after capital(1) when the guess is right, at most 17
 * in all. Galloping out from the guess (1, 2, 4, ... runs) was measured and rejected: under
 * a large budget the guess sits at the 10,000-run cap while thin books put the boundary
 * thousands of runs lower, and galloping that far took 9.3 evaluations per row against 6.5
 * for bisecting (all 30,272 priced rows, 100B ISK budget). Each evaluation is capitalAtRuns,
 * which builds no breakdown, so the search stays a fraction of the row's cost.
 */
function largestAffordableRuns(capitalForRuns: CapitalForRuns, budget: number, cap: number, perRun: number): number {
  if (cap < 1 || perRun > budget) return 0;
  const fits = (runs: number): boolean => {
    const capital = capitalForRuns(runs);
    return capital !== null && capital <= budget;
  };
  // Invariant: `lo` fits, `hi` does not (cap + 1 stands in for "past the cap").
  let lo = 1;
  let hi = cap + 1;
  const guess = Math.min(cap, Math.max(1, Math.floor(budget / perRun)));
  if (guess > 1 && !fits(guess)) {
    hi = guess;
  } else {
    // capital(1) = perRun fits, so a guess of 1 needs no check.
    lo = guess;
    if (lo < cap) {
      if (fits(lo + 1)) lo += 1;
      else hi = lo + 1;
    }
  }
  while (lo + 1 < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (fits(mid)) lo = mid;
    else hi = mid;
  }
  return lo;
}
