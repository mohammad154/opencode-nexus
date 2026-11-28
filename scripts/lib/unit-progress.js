/**
 * Which planned execution units still owe an implementation pass.
 *
 * A unit is settled when its task review is approved, or when a reviewer
 * timeout for it stands and convergence accepts it as the terminal review
 * outcome. The state machine, the next-action planner, and the advance executor
 * all read these helpers, so they cannot disagree about what is left.
 */
import {
  acceptedReviewerTimeout,
  approvedReviews,
  plannedUnitIds,
  plannedUnits,
} from "./traceability.js";
import { readReviewerTimeouts } from "./subagent-budget.js";

/** Planned units whose reviewer timeout convergence accepts, in plan order. */
export function reviewTimedOutUnitIds(state = {}, worktree = null) {
  if (!worktree || !state?.run_id) return [];
  const planned = plannedUnitIds(state);
  const timeouts = readReviewerTimeouts(worktree, state.run_id, planned);
  return planned.filter((unit) => acceptedReviewerTimeout(state, unit, timeouts[unit]));
}

export function settledUnitIds(state = {}, worktree = null) {
  return new Set([
    ...approvedReviews(state).keys(),
    ...reviewTimedOutUnitIds(state, worktree),
  ]);
}

/** Planned units not yet settled. `resolving` names the unit being closed now. */
export function owedUnitIds(state = {}, worktree = null, resolving = null) {
  const settled = settledUnitIds(state, worktree);
  if (resolving) settled.add(String(resolving));
  return plannedUnitIds(state).filter((unit) => !settled.has(unit));
}

/** The first owed unit, in plan order, whose dependencies are all settled. */
export function nextOwedUnit(state = {}, worktree = null, resolving = null) {
  const settled = settledUnitIds(state, worktree);
  if (resolving) settled.add(String(resolving));
  return (
    plannedUnits(state).find(
      (unit) =>
        !settled.has(unit.id) &&
        (Array.isArray(unit.depends_on) ? unit.depends_on : []).every((dep) =>
          settled.has(String(dep)),
        ),
    ) || null
  );
}
