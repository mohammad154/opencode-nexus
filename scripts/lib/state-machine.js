import path from "path";
import { spawnSync } from "node:child_process";
import { normalizeAndValidateHandoff } from "./migrate-artifacts.js";
import {
  validateBlastReport,
  validateDriftReport,
  validateImpactReport,
  validatePlanAdvisorHandoff,
} from "./schema-validate.js";
import { isPlanCommitAcceptable } from "./drift.js";
import { createDefaultProviders, getAgentCallBudget } from "./providers.js";
import {
  sealProviderArtifact,
  sealArtifact,
  verifySealedArtifact,
} from "./artifact-seal.js";

import {
  effectivePolicy,
  applyBlastEscalation,
  applyImpactEscalation,
  hasExplicitBlastVerification,
  hasExplicitImpactVerification,
  isUnknownBlast,
  isUnknownGraph,
  isUnknownImpact,
  maxReview,
  requiresTdd,
  isAcceptablePreImpact,
} from "./policy.js";
import {
  normalizePlanningMode,
  planningModeFromEvidence,
  planAdvisorCallCount,
  planAdvisorDecision,
  normalizePlanAdvisorDecision,
  compactEligibility,
  validatePlanAdvisorModelDiversity,
} from "./planning.js";
import { checkPlanFile } from "./plan-check.js";
import {
  convergenceErrors,
  convergenceReport,
  plannedUnitIds,
  reviewerTimeoutStands,
  traceMatrix,
} from "./traceability.js";
import { nextOwedUnit, owedUnitIds } from "./unit-progress.js";
import { inspectWorkspace } from "./workspace-integrity.js";
import { validateContainedPath } from "./filesystem-boundary.js";
import {
  assertScopeLock,
  assertTransitionScopeLock,
} from "./scope-lock.js";
import {
  DEFAULT_MAX_VERIFICATION_REPAIR_ATTEMPTS,
  classifyReviewerCommands,
  fixLoopDecision,
  isApprovalAdmissible,
  isBlockingFinding,
  resolveMaxReviewRounds,
} from "./review-protocol.js";
import {
  directImplementErrors,
  directReviewRequired,
  isDirectFastPath,
} from "./fast-path.js";
import { readReviewerTimeouts, readSubagentTimeouts } from "./subagent-budget.js";
import { assertReviewPackageBound } from "./review-package.js";
import { normalizeAllowedFiles, outOfScopePaths } from "./direct-scope.js";

export const STATES = [
  "CREATED",
  "BRAINSTORMING",
  "WAITING_FOR_USER",
  "PLANNED",
  "TASK_IMPACT_READY",
  "IMPLEMENTING",
  "VERIFYING",
  "REVIEWING",
  "FINAL_REVIEWING",
  "FINAL_VERIFYING",
  "COMPLETED",
  "BLOCKED",
  "FAILED",
];

/** Primary happy-path order (task loop re-enters TASK_IMPACT_READY). */
export const LINEAR = [
  "CREATED",
  "BRAINSTORMING",
  "PLANNED",
  "TASK_IMPACT_READY",
  "IMPLEMENTING",
  "VERIFYING",
  "REVIEWING",
  "FINAL_REVIEWING",
  "FINAL_VERIFYING",
  "COMPLETED",
];

const TERMINAL = new Set(["COMPLETED", "FAILED"]);
/** @deprecated V5 has no classify gate; kept for import compatibility. */
export const CLASSIFY_APPLY_SOURCE = "classify-apply";

/** Alias for tests/docs that still say IMPACT_READY. */
export const IMPACT_READY = "TASK_IMPACT_READY";

function nowIso() {
  return new Date().toISOString();
}

export function sealImpactArtifact(report, worktreeHead = null) {
  return sealProviderArtifact(report, worktreeHead);
}

/** Seal provider-run verification evidence bound to worktree HEAD. */
export function sealVerificationReport(report, worktreeHead = null) {
  return sealProviderArtifact(report, worktreeHead);
}

/** Seal provider-measured TDD evidence bound to worktree HEAD. */
export function sealTddArtifact(report, worktreeHead = null) {
  return sealProviderArtifact(report, worktreeHead);
}

export { verifySealedArtifact, sealArtifact };


/** @deprecated Use sealImpactArtifact */
export function sealGraphArtifact(graph, worktreeHead = null) {
  return sealImpactArtifact(graph, worktreeHead);
}

/** @deprecated Use sealImpactArtifact */
export function sealBlastArtifact(report, worktreeHead = null) {
  return sealImpactArtifact(report, worktreeHead);
}

const VERIFICATION_STATUSES = new Set([
  "PENDING",
  "RUNNING",
  "PASSED",
  "FAILED",
  "TIMED_OUT",
]);

function verificationPhaseRecord(state, phase) {
  const record = state?.verification;
  if (!record || typeof record !== "object") return null;
  if (record.phase && record.phase !== phase) return null;
  return record;
}

function verificationStatusFor(state, phase) {
  const record = verificationPhaseRecord(state, phase);
  const status = record?.status || state?.verification_status;
  if (VERIFICATION_STATUSES.has(status)) return status;

  // Read-only compatibility inference for pre-lifecycle runs. Migration writes
  // the explicit status on the next state write, but a valid sealed artifact is
  // sufficient to avoid stranding a historical run in memory.
  const field = phase === "FINAL" ? "final_verification" : "provider_verification";
  const artifact = state?.[field];
  return verifySealedArtifact(artifact) && artifact.ok === true
    ? "PASSED"
    : "PENDING";
}

function assertTddEvidenceForReview(state, ctx, errors) {
  if (!requiresTdd(state) || verificationPolicyExempt(state)) return;
  if (ctx.tdd_evidence) {
    errors.push("caller-supplied tdd_evidence rejected — run nexus verify");
  }
  const tddEvidence = state.tdd_evidence;
  if (!tddEvidence || !verifySealedArtifact(tddEvidence)) {
    errors.push("TDD requires provider-sealed TDD evidence report");
    return;
  }
  if (
    !tddEvidence.red ||
    tddEvidence.red.exit_code === 0 ||
    tddEvidence.red.exit_code == null
  ) {
    errors.push("TDD requires red evidence with non-zero exit_code before fix");
  }
  if (!tddEvidence.green || tddEvidence.green.exit_code !== 0) {
    errors.push("TDD requires green evidence with exit_code 0 after fix");
  }
  if (tddEvidence.ok !== true) {
    errors.push("provider TDD verification failed");
  }
  const worktree = ctx.worktree || state.worktree;
  if (worktree && tddEvidence.worktree_head) {
    const head = gitRevParse(worktree, "HEAD");
    if (head && tddEvidence.worktree_head !== head) {
      errors.push("tdd_evidence worktree_head mismatch with current HEAD");
    }
  }
}

/**
 * Authorization gates consume only evidence durably written by `nexus verify`.
 * In particular, a caller cannot smuggle a digest-shaped provider artifact into
 * a transition: an artifact digest proves integrity, not producer identity.
 */
function assertCompletedVerification(state, ctx, errors, { phase = "TASK" } = {}) {
  const verificationField = phase === "FINAL" ? "final_verification" : "provider_verification";
  const impactField = phase === "FINAL" ? "final_post_impact" : "post_impact";
  if (ctx[verificationField]) {
    errors.push(`caller-supplied ${verificationField} rejected — run nexus verify`);
  }
  if (ctx[impactField]) {
    errors.push(`caller-supplied ${impactField} rejected — run nexus verify`);
  }

  const status = verificationStatusFor(state, phase);
  if (status !== "PASSED") {
    errors.push(`${phase === "FINAL" ? "FINAL_VERIFYING" : "VERIFYING"} verification status must be PASSED (got ${status})`);
  }

  const verification = verificationPhaseRecord(state, phase);
  const artifact = state?.[verificationField];
  if (!verifySealedArtifact(artifact) || artifact.ok !== true) {
    errors.push(`${phase === "FINAL" ? "COMPLETED" : "REVIEWING"} requires sealed ${verificationField}.ok from nexus verify`);
  }

  const postImpact = state?.[impactField];
  if (!verifySealedArtifact(postImpact)) {
    errors.push(`${phase === "FINAL" ? "COMPLETED" : "REVIEWING"} requires sealed ${impactField} from nexus verify`);
  }

  const worktree = ctx.worktree || state?.worktree;
  if (worktree) {
    const head = gitRevParse(worktree, "HEAD");
    for (const [label, candidate] of [
      [verificationField, artifact],
      [impactField, postImpact],
    ]) {
      if (head && candidate?.worktree_head !== head) {
        errors.push(`${label} worktree_head mismatch with current HEAD`);
      }
    }
    if (head && verification?.worktree_head && verification.worktree_head !== head) {
      errors.push("verification worktree_head mismatch with current HEAD");
    }
  }

  if (
    verification?.worktree_head &&
    artifact?.worktree_head &&
    verification.worktree_head !== artifact.worktree_head
  ) {
    errors.push("verification summary does not match provider verification HEAD");
  }
  if (
    verification?.worktree_head &&
    postImpact?.worktree_head &&
    verification.worktree_head !== postImpact.worktree_head
  ) {
    errors.push("verification summary does not match post-impact HEAD");
  }

  if (phase === "FINAL") {
    if (!worktree) {
      errors.push(
        "COMPLETED requires a bound worktree for post-verification source-state validation",
      );
    } else {
      const workspace = inspectWorkspace(worktree);
      if (!workspace.available) {
        errors.push(
          `COMPLETED cannot validate current workspace integrity: ${workspace.error || "measurement unavailable"}`,
        );
      } else {
        const evidenceDigest = artifact?.workspace_digest;
        if (artifact?.workspace_clean !== true || !Array.isArray(artifact?.dirty_paths)) {
          errors.push(
            "COMPLETED requires final verification evidence proving a clean non-runtime workspace",
          );
        } else if (artifact.dirty_paths.length > 0) {
          errors.push(
            `COMPLETED rejects final verification evidence with dirty source paths: ${artifact.dirty_paths.join(", ")}`,
          );
        }
        if (!evidenceDigest || artifact?.content_digest !== evidenceDigest) {
          errors.push(
            "COMPLETED requires matching content_digest and workspace_digest in final verification evidence",
          );
        }
        if (verification?.workspace_digest !== evidenceDigest) {
          errors.push(
            "COMPLETED requires verification summary workspace digest to match final verification evidence",
          );
        }
        if (workspace.workspace_digest !== evidenceDigest) {
          errors.push(
            "COMPLETED rejected: non-runtime workspace changed after final verification (workspace digest mismatch)",
          );
        }
      }
    }
  }

  if (phase === "TASK") assertTddEvidenceForReview(state, ctx, errors);
  if (
    phase === "TASK" &&
    state.tdd_evidence &&
    verification?.worktree_head &&
    state.tdd_evidence.worktree_head !== verification.worktree_head
  ) {
    errors.push("verification summary does not match TDD evidence HEAD");
  }
}

function gitRevParse(worktree, rev = "HEAD") {
  if (!worktree) return null;
  try {
    const r = spawnSync("git", ["rev-parse", rev], {
      cwd: worktree,
      encoding: "utf8",
    });
    if (r.status !== 0) return null;
    return String(r.stdout || "").trim() || null;
  } catch {
    return null;
  }
}

function gitCurrentBranch(worktree) {
  if (!worktree) return null;
  try {
    const r = spawnSync("git", ["branch", "--show-current"], {
      cwd: worktree,
      encoding: "utf8",
    });
    if (r.status !== 0) return null;
    return String(r.stdout || "").trim() || null;
  } catch {
    return null;
  }
}

function gitIsAncestor(worktree, ancestor, descendant) {
  if (!worktree || !ancestor || !descendant) return null;
  if (ancestor === descendant) return true;
  const r = spawnSync(
    "git",
    ["merge-base", "--is-ancestor", ancestor, descendant],
    { cwd: worktree, encoding: "utf8" },
  );
  if (r.status === 0) return true;
  if (r.status === 1) return false;
  return null;
}

/**
 * Measure working-tree paths for reviewer authorization.
 *
 * An unavailable Git status is not equivalent to a clean workspace. Keep the
 * availability/error evidence explicit so authorization gates can fail closed.
 *
 * @returns {{available: boolean, dirty_paths: string[], error?: string}}
 */
export function gitDirtyPaths(worktree) {
  if (!worktree) {
    return {
      available: false,
      dirty_paths: [],
      error: "git status unavailable: worktree path is required",
    };
  }

  let result;
  try {
    result = spawnSync(
      "git",
      ["status", "--porcelain", "--untracked-files=all"],
      { cwd: worktree, encoding: "utf8" },
    );
  } catch (error) {
    return {
      available: false,
      dirty_paths: [],
      error: `git status unavailable: ${error?.message || String(error)}`,
    };
  }

  if (result.error || result.status !== 0) {
    const detail = String(result.stderr || result.stdout || "").trim();
    return {
      available: false,
      dirty_paths: [],
      error: `git status unavailable: ${result.error?.message || detail || `exit status ${result.status}`}`,
    };
  }

  return {
    available: true,
    dirty_paths: String(result.stdout || "")
      .split(/\r?\n/)
      .map((line) => line.slice(3).trim())
      .filter(Boolean)
      .map((file) => file.replace(/^"|"$/g, "")),
  };
}

export function requiredEvidence(from, to) {
  const map = {
    "CREATED->BRAINSTORMING": [],
    "BRAINSTORMING->WAITING_FOR_USER": ["question"],
    "WAITING_FOR_USER->BRAINSTORMING": [],
    "BRAINSTORMING->PLANNED": ["plan_path", "plan_check"],
    "PLANNED->TASK_IMPACT_READY": ["impact"],
    "TASK_IMPACT_READY->IMPLEMENTING": [
      "branch",
      "impact",
      "acceptance_criteria",
      "drift",
    ],
    "IMPLEMENTING->VERIFYING": ["implementer_handoff"],
    "VERIFYING->REVIEWING": ["provider_verification"],
    "VERIFYING->TASK_IMPACT_READY": ["verification_repair", "impact"],
    "REVIEWING->TASK_IMPACT_READY": ["review_handoff"],
    "REVIEWING->FINAL_REVIEWING": ["review_handoff", "review_package"],
    "REVIEWING->FINAL_VERIFYING": ["review_handoff", "review_package"],
    "FINAL_REVIEWING->FINAL_VERIFYING": ["review_handoff", "review_package"],
    "FINAL_REVIEWING->TASK_IMPACT_READY": ["review_handoff"],
    "FINAL_VERIFYING->TASK_IMPACT_READY": ["verification_repair", "impact"],
    "FINAL_VERIFYING->COMPLETED": ["final_verification"],
  };
  return map[`${from}->${to}`] || [];
}

function sharedHandoffBindingErrors(data, state, role) {
  const errors = [];
  if (data.legacy_unverified === true) {
    errors.push(
      `${role} handoff is legacy_unverified and cannot satisfy gates`,
    );
  }
  if (state.run_id && data.run_id != null && data.run_id !== state.run_id) {
    errors.push(
      `${role} handoff run_id mismatch (got ${data.run_id}, want ${state.run_id})`,
    );
  }
  if (state.run_id && (data.run_id == null || data.run_id === "")) {
    errors.push(`${role} handoff missing run_id binding`);
  }
  const unit = state.current_unit;
  if (unit) {
    const handoffUnit = data.unit_or_task || data.task_id;
    if (!handoffUnit) {
      errors.push(`${role} handoff missing unit_or_task/task_id binding`);
    } else if (handoffUnit !== unit) {
      errors.push(
        `${role} handoff unit mismatch (got ${handoffUnit}, want ${unit})`,
      );
    }
  }
  return errors;
}

/**
 * Implementer binding: base_commit must match pre-implementation head_commit;
 * commit is the new implementation commit (not the pre-impl HEAD).
 */
export function bindImplementerHandoffErrors(data, state, ctx = {}) {
  const errors = sharedHandoffBindingErrors(data, state, "implementer");
  const base = state.head_commit;
  if (base) {
    if (!data.base_commit) {
      errors.push("implementer handoff missing base_commit binding");
    } else if (data.base_commit !== base) {
      errors.push(
        `implementer handoff base_commit mismatch (got ${data.base_commit}, want ${base})`,
      );
    }
  }
  if (!data.commit) {
    errors.push("implementer handoff missing commit binding");
  } else if (base && data.commit === base && ctx.require_new_commit === true) {
    errors.push(
      "implementer handoff commit must be a new implementation commit, not base_commit",
    );
  }

  const worktree = ctx.worktree || state.worktree;
  if (worktree && data.commit) {
    const head = gitRevParse(worktree, "HEAD");
    if (head && data.commit !== head) {
      errors.push(
        `implementer handoff commit mismatch vs feature-branch HEAD (got ${data.commit}, want ${head})`,
      );
    }
    if (data.base_commit && data.commit) {
      const ancestor = gitIsAncestor(worktree, data.base_commit, data.commit);
      if (ancestor === false) {
        errors.push(
          "implementer handoff commit is not a descendant of base_commit",
        );
      }
    }
  }
  return errors;
}

/**
 * Reviewer binding: reviewed_commit must equal implementer_commit (post-impl).
 */
export function bindReviewerHandoffErrors(data, state, role) {
  const errors = sharedHandoffBindingErrors(data, state, role);
  if (role && data?.agent && data.agent !== role) {
    errors.push(
      `${role} handoff agent mismatch (got ${data.agent}, want ${role})`,
    );
  }
  const expected = state.implementer_commit;
  if (expected) {
    if (!data.reviewed_commit) {
      errors.push(`${role} handoff missing reviewed_commit binding`);
    } else if (data.reviewed_commit !== expected) {
      errors.push(
        `${role} handoff reviewed_commit mismatch (got ${data.reviewed_commit}, want ${expected})`,
      );
    }
  } else if (state.head_commit && data.reviewed_commit) {
    // No implementer_commit yet — reject using pre-impl head as a stand-in
    if (
      data.reviewed_commit === state.head_commit &&
      !state.implementer_commit
    ) {
      errors.push(
        `${role} handoff reviewed_commit cannot bind to pre-implementation head_commit`,
      );
    }
  }
  return errors;
}

function wantsNextTask(ctx, state) {
  return (
    ctx.next_task === true ||
    ctx.more_tasks === true ||
    Boolean(ctx.next_unit) ||
    Boolean(ctx.current_unit && ctx.current_unit !== state.current_unit)
  );
}

function planAdvisorEvidence(ctx = {}, state = {}) {
  return (
    ctx.plan_advisor_handoff ||
    ctx.plan_advisor ||
    state.plan_advisor_handoff ||
    state.plan_advisor ||
    null
  );
}

/**
 * Collect the planning evidence the deterministic helpers need, from the
 * classification artifact, run state, and transition context.
 */
function planningEvidence(ctx = {}, state = {}) {
  const classification = {
    ...(state.classification || {}),
    ...(ctx.classification || {}),
  };
  return {
    ...classification,
    ...state,
    ...ctx,
    planning_mode:
      ctx.planning_mode ||
      ctx.planningMode ||
      state.planning_mode ||
      ctx.plan_check?.planning_mode,
    files_changed:
      ctx.files_changed ??
      ctx.filesChanged ??
      classification.files_changed ??
      classification.filesChanged,
    estimated_lines:
      ctx.estimated_lines ??
      ctx.estimatedLines ??
      classification.estimated_lines ??
      classification.estimatedLines,
    change_class:
      ctx.change_class ||
      ctx.changeClass ||
      classification.change_class ||
      state.change_class,
  };
}

function planningModeFromContext(ctx = {}, state = {}) {
  return planningModeFromEvidence(planningEvidence(ctx, state));
}

/**
 * Derive the plan-advisor decision from persisted evidence.
 *
 * A caller-supplied `plan_advisor_decision` is never trusted on its own: the
 * deterministic derivation runs first, and a caller claim can only *raise*
 * `required`, never clear it. This is what stops an orchestrator from inventing
 * `required: false` to skip an independent challenge.
 *
 * A decision already stored in run state is re-derived rather than reused, so a
 * decision made from thinner earlier evidence cannot outlive that evidence.
 */
function resolvePlanAdvisorDecision(ctx = {}, state = {}, planningMode = null) {
  const evidence = planningEvidence(ctx, state);
  evidence.planning_mode =
    planningMode ||
    planningModeFromContext(ctx, state) ||
    normalizePlanningMode(state.planning_mode, "compact");
  const derived = planAdvisorDecision(evidence);
  const claimed = normalizePlanAdvisorDecision(
    ctx.plan_advisor_decision ?? ctx.planAdvisorDecision,
  );
  if (derived.required || !claimed) return derived;
  if (claimed.required) {
    return {
      ...derived,
      required: true,
      reason_codes: ["CALLER_DECLARED_UNCERTAINTY", ...claimed.reason_codes],
      precedence: "caller_declared_uncertainty",
    };
  }
  return derived;
}

function canonicalPlanPath(worktree) {
  return path.resolve(worktree, ".opencode", "plans", "PLAN.md");
}

/**
 * Recompute plan authority from the canonical plan in the bound worktree.
 * `plan_exists`, `plan_path`, and `plan_check` are caller hints only; none of
 * them can establish PLANNED authority. The returned context replaces those
 * hints with the freshly measured canonical result before it is persisted.
 */
export function revalidateCanonicalPlanEvidence(state = {}, ctx = {}) {
  const adminSkip =
    (ctx.plan_skip === true || ctx.planSkip === true) &&
    (state.compatibility_mode === "v3-admin" ||
      ctx.compatibility_mode === "v3-admin" ||
      ctx.admin_plan_skip === true);
  if (adminSkip) {
    return {
      ok: true,
      adminSkip: true,
      planPath: null,
      planCheck: null,
      ctx,
      errors: [],
    };
  }

  const worktree = ctx.worktree || state.worktree;
  if (!worktree || typeof worktree !== "string" || !worktree.trim()) {
    return {
      ok: false,
      adminSkip: false,
      planPath: null,
      planCheck: null,
      ctx,
      errors: [
        "PLANNED requires a bound worktree to independently locate and recompute .opencode/plans/PLAN.md",
      ],
    };
  }

  const planPath = canonicalPlanPath(worktree);
  const requestedPath = ctx.plan_path || ctx.planPath;
  const errors = [];
  let requestedAbsolute = null;
  if (requestedPath !== undefined && requestedPath !== null) {
    if (typeof requestedPath !== "string" || !requestedPath.trim()) {
      errors.push("PLANNED plan_path must be a non-empty string when supplied");
    } else {
      requestedAbsolute = path.resolve(worktree, requestedPath);
    }
  }
  if (requestedAbsolute && requestedAbsolute !== planPath) {
    errors.push(
      `PLANNED ignores non-canonical plan_path; expected ${planPath} (got ${requestedPath})`,
    );
  }

  const planningMode =
    planningModeFromContext(ctx, state) ||
    normalizePlanningMode(state.planning_mode, "compact");
  const planBoundary = validateContainedPath(worktree, planPath, {
    allowMissing: true,
    rejectSymlinks: true,
  });
  let planCheck = null;
  if (!planBoundary.ok) {
    errors.push(
      `canonical PLAN.md violates filesystem boundary (${planBoundary.reason})`,
    );
  } else {
    try {
      planCheck = checkPlanFile(planPath, { planningMode });
    } catch (error) {
      errors.push(`canonical plan-check failed: ${String(error?.message || error)}`);
    }
  }
  if (!planCheck || planCheck.ok !== true) {
    const details = (planCheck?.errors || [])
      .map((error) => error?.message || String(error))
      .join("; ");
    errors.push(
      `PLANNED requires a passing canonical deterministic plan-check${details ? `: ${details}` : ""}`,
    );
  }

  const authoritative = {
    ...ctx,
    worktree,
    plan_path: planPath,
    plan_exists: Boolean(planCheck?.ok === true),
    plan_check: planCheck,
  };
  if (planCheck?.ok === true) {
    authoritative.execution_units = planCheck.execution_units;
    authoritative.units = planCheck.execution_units;
    authoritative.tasks = planCheck.execution_units;
    authoritative.task_count = planCheck.execution_units.length;
  }
  return {
    ok: errors.length === 0,
    adminSkip: false,
    planPath,
    planCheck,
    ctx: authoritative,
    errors,
  };
}

function planAdvisorCallsFromContext(ctx = {}, state = {}) {
  const evidence = planAdvisorEvidence(ctx, state);
  if (Number.isFinite(Number(evidence?.calls))) {
    return Math.max(0, Math.floor(Number(evidence.calls)));
  }
  if (evidence?.called === false) return 0;
  if (evidence) return 1;
  if (Number.isFinite(Number(ctx.plan_advisor_calls))) {
    return Math.max(0, Math.floor(Number(ctx.plan_advisor_calls)));
  }
  if (Number.isFinite(Number(state.plan_advisor_calls))) {
    return Math.max(0, Math.floor(Number(state.plan_advisor_calls)));
  }
  return 0;
}

function hasCriticalPlanDisagreement(ctx = {}, advisor = null) {
  return Boolean(
    ctx.critical_disagreement === true ||
      ctx.criticalDisagreement === true ||
      advisor?.critical_disagreement === true ||
      advisor?.criticalDisagreement === true ||
      advisor?.verdict === "CRITICAL_DISAGREEMENT" ||
      advisor?.plan_verdict === "CRITICAL_DISAGREEMENT",
  );
}

function finalReviewReuseRequested(ctx = {}) {
  return Boolean(
    ctx.reuse_final_review === true ||
      ctx.single_unit_final_review_reuse === true ||
      ctx.final_review_reuse === true,
  );
}

function currentReviewTip(state, ctx = {}) {
  // Final-review reuse is a provenance-sensitive shortcut. A persisted
  // implementer commit is not a substitute for recomputing the current tip
  // from the bound worktree.
  return ctx.worktree ? gitRevParse(ctx.worktree, "HEAD") : null;
}

function reviewerWorkspaceMutationErrors(worktree) {
  if (!worktree) return [];
  const status = gitDirtyPaths(worktree);
  if (!status.available) {
    return [`reviewer approval rejected: workspace status unavailable (${status.error})`];
  }
  const dirtyCode = status.dirty_paths.filter(
    (file) => !file.startsWith(".opencode/"),
  );
  return dirtyCode.length > 0
    ? [`reviewer approval rejected: workspace changed outside .opencode (${dirtyCode.join(", ")})`]
    : [];
}

function executionUnitCount(value) {
  if (Array.isArray(value)) return value.length;
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
    return value;
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    return Number(value.trim());
  }
  return null;
}

function unitCountEntries(source = {}) {
  const entries = [];
  for (const key of ["execution_units", "units", "tasks", "task_count", "unit_count"]) {
    const value = source?.[key];
    if (value == null) continue;
    entries.push({ name: key, count: executionUnitCount(value) });
  }
  const planCheck = source?.plan_check;
  if (planCheck && typeof planCheck === "object") {
    for (const key of ["execution_units", "tasks", "unit_count"]) {
      const value = planCheck[key];
      if (value == null) continue;
      entries.push({ name: `plan_check.${key}`, count: executionUnitCount(value) });
    }
  }
  return entries;
}

function plannedUnitCountErrors(ctx = {}) {
  const entries = unitCountEntries(ctx);
  const errors = entries
    .filter((entry) => entry.count == null)
    .map((entry) => `PLANNED has invalid execution-unit count evidence in ${entry.name}`);
  const counts = [...new Set(entries.map((entry) => entry.count).filter((count) => count != null))];
  if (counts.some((count) => count < 1)) {
    errors.push("PLANNED requires at least one execution unit in its plan evidence");
  }
  if (counts.length > 1) {
    errors.push(
      `PLANNED execution-unit count mismatch: ${entries
        .map((entry) => `${entry.name}=${entry.count ?? "invalid"}`)
        .join(", ")}`,
    );
  }
  return errors;
}

function stateUnitCount(state = {}) {
  const counts = unitCountEntries(state)
    .map((entry) => entry.count)
    .filter((count) => count != null);
  return counts.length > 0 ? Math.max(...counts) : null;
}

function taskReviewPackageSnapshot(reviewPackage) {
  if (!reviewPackage || typeof reviewPackage !== "object") return null;
  return {
    schema_version: reviewPackage.schema_version || null,
    scope: reviewPackage.scope || null,
    run_id: reviewPackage.run_id || null,
    unit_or_task: reviewPackage.unit_or_task || null,
    base_commit: reviewPackage.base_commit || null,
    head_commit: reviewPackage.head_commit || null,
    path: reviewPackage.path || null,
    digest_sha256: reviewPackage.digest_sha256 || null,
    acceptance_criteria: Array.isArray(reviewPackage.acceptance_criteria)
      ? reviewPackage.acceptance_criteria
      : [],
    changed_files: Array.isArray(reviewPackage.changed_files)
      ? reviewPackage.changed_files
      : [],
    production_files: Array.isArray(reviewPackage.production_files)
      ? reviewPackage.production_files
      : [],
  };
}

function taskReviewHistoryEntry(state, handoff, reviewPackage) {
  const id = String(
    state.current_unit || handoff.unit_or_task || handoff.task_id || "current-unit",
  );
  return {
    id,
    acceptance_criteria: state.acceptance_criteria || [],
    reviewed_commit: handoff.reviewed_commit,
    verdict: handoff.verdict,
    review_handoff: handoff,
    review_package: taskReviewPackageSnapshot(reviewPackage),
  };
}

/**
 * Convergence is computed from recorded approvals, but the approval that
 * authorizes *this* transition is only written by the reducer afterwards.
 * Project it into the state first, using the same history shape, so the gate
 * sees the unit being approved right now.
 *
 * This cannot manufacture coverage: the projected handoff is the same one the
 * transition's own admissibility check must accept, and it only ever covers the
 * current unit.
 */
/**
 * The unit being authorized must be one the PLANNED gate persisted. Runs whose
 * plan persisted no units are unaffected.
 */
function unitIdentityErrors(state = {}, ctx = {}) {
  const planned = plannedUnitIds(state);
  if (planned.length === 0) return [];
  const unit = String(ctx.current_unit || ctx.unit || state.current_unit || "").trim();
  if (!unit) {
    return [
      `IMPLEMENTING requires current_unit naming a planned execution unit (${planned.join(", ")})`,
    ];
  }
  if (!planned.includes(unit)) {
    return [
      `IMPLEMENTING unit ${unit} is not a planned execution unit (${planned.join(", ")})`,
    ];
  }
  return [];
}

function convergenceState(state = {}, ctx = {}) {
  const raw =
    ctx.review_handoff || ctx.unified_handoff || ctx.integration_handoff || null;
  if (!raw || typeof raw !== "object") return state;
  if (raw.verdict !== "APPROVED") return state;
  const scope = String(raw.review_scope || "task");
  if (scope !== "task") return state;
  const history = Array.isArray(state.task_history) ? [...state.task_history] : [];
  history.push(
    taskReviewHistoryEntry(state, raw, ctx.review_package || state.review_package),
  );
  return { ...state, task_history: history };
}

function singleUnitReuseErrors(state, ctx, handoff, reviewPackage) {
  const errors = [];
  if (!ctx.worktree) {
    errors.push(
      "single-unit final-review reuse requires a bound worktree for HEAD and digest verification",
    );
  }
  if (stateUnitCount(state) !== 1) {
    errors.push(
      "single-unit final-review reuse is allowed only when the run has exactly one execution unit",
    );
  }
  if (wantsNextTask(ctx, state)) {
    errors.push("single-unit final-review reuse cannot be used when more tasks remain");
  }
  if (ctx.code_changed_after_review === true || ctx.digest_unchanged === false) {
    errors.push("single-unit final-review reuse requires unchanged code after task review");
  }
  if (ctx.worktree) {
    const status = gitDirtyPaths(ctx.worktree);
    if (!status.available) {
      errors.push(
        `single-unit final-review reuse rejected: workspace status unavailable (${status.error})`,
      );
    } else {
      const dirtyCode = status.dirty_paths.filter(
        (file) => !file.startsWith(".opencode/"),
      );
      if (dirtyCode.length > 0) {
        errors.push(
          `single-unit final-review reuse rejected: code changed after review (${dirtyCode.join(", ")})`,
        );
      }
    }
  }
  if (!reviewPackage || typeof reviewPackage !== "object") {
    errors.push("single-unit final-review reuse requires the task review package");
  } else {
    if (reviewPackage.scope !== "task") {
      errors.push('single-unit final-review reuse requires review_package.scope "task"');
    }
    if (!reviewPackage.digest_sha256) {
      errors.push("single-unit final-review reuse requires review_package.digest_sha256");
    }
  }
  const tip = currentReviewTip(state, ctx);
  if (!tip) {
    errors.push("single-unit final-review reuse requires a verifiable final HEAD");
  } else if (!handoff?.reviewed_commit || handoff.reviewed_commit !== tip) {
    errors.push(
      `single-unit final-review reuse requires reviewed_commit to equal final HEAD (got ${handoff?.reviewed_commit || "missing"}, want ${tip})`,
    );
  }
  if (reviewPackage?.head_commit && tip && reviewPackage.head_commit !== tip) {
    errors.push(
      `single-unit final-review reuse requires review_package.head_commit to equal final HEAD (got ${reviewPackage.head_commit}, want ${tip})`,
    );
  }
  return errors;
}

function formatValidationErrors(errors = []) {
  return errors
    .map((e) => {
      if (e && typeof e === "object") {
        return e.path ? `${e.path}: ${e.message}` : String(e.message || e);
      }
      return String(e);
    })
    .join("; ");
}

function validateReviewerApproval(handoff, state, ctx, {
  expectedScope,
  label,
}) {
  const errors = [];
  const {
    ok,
    data,
    errors: he,
  } = normalizeAndValidateHandoff("reviewer", handoff || {});
  if (!ok || data.verdict !== "APPROVED") {
    errors.push(
      `${label} requires reviewer APPROVED: ${formatValidationErrors(he || []) || data?.verdict} (run: nexus run handoff-template --role reviewer)`,
    );
    return { ok: false, errors, data };
  }
  if (data.agent && data.agent !== "reviewer") {
    errors.push(`review requires agent "reviewer", got "${data.agent}"`);
  }
  if ((data.review_scope || "task") !== expectedScope) {
    errors.push(
      `${label} requires review_scope "${expectedScope}" (got ${data.review_scope || "task"})`,
    );
  }
  errors.push(...bindReviewerHandoffErrors(data, state, "reviewer"));
  const pkg = ctx.review_package || state.review_package;
  const adm = isApprovalAdmissible(data, state, {
    review_package: pkg,
    review_scope: expectedScope,
  });
  if (!adm.ok) {
    errors.push(...adm.errors.map((e) => `approval not admissible: ${e}`));
  }
  if (canSelfApproveSafe(state, data, ctx)) {
    errors.push("no self-approval: reviewer agent matches implementer");
  }
  const boundWorktree = ctx.worktree || state.worktree;
  errors.push(...reviewerWorkspaceMutationErrors(boundWorktree));
  if (!pkg) {
    errors.push(`${label}: APPROVED reviewer handoff requires review_package; null is not authoritative`);
  }
  const pkgCheck = assertReviewPackageBound(pkg, {
    scope: expectedScope,
    worktree: boundWorktree,
    state,
    handoff: data,
    requireDigest: true,
  });
  if (!pkgCheck.ok) {
    errors.push(...pkgCheck.errors.map((e) => `${label}: ${e}`));
  }
  return { ok: errors.length === 0, errors, data };
}

function verificationPolicyExempt(state) {
  const policy = state?.verification_policy;
  return policy && policy.exempt === true;
}

/**
 * Collect the checks an implementer reports having run during implementation.
 *
 * `development_checks` is the current field; `verification_gates` remains
 * accepted for compatibility. Both mean the same thing: *checks attempted
 * during implementation*. Neither is authoritative verification evidence —
 * `nexus verify` is the single authoritative owner of the required ladder, and
 * VERIFYING → REVIEWING still requires its sealed PASSED artifact.
 */
function implementationChecks(data) {
  const development = Array.isArray(data?.development_checks)
    ? data.development_checks
    : [];
  const legacy = Array.isArray(data?.verification_gates)
    ? data.verification_gates
    : [];
  return [...development, ...legacy];
}

function assertVerificationGates(data, state, errors, ctx = {}) {
  if (data.legacy_unverified === true) {
    errors.push("implementer handoff is legacy_unverified");
    return;
  }
  const exempt = verificationPolicyExempt(state);

  if (!exempt) {
    const checks = implementationChecks(data);
    if (checks.length === 0) {
      errors.push(
        "VERIFYING requires non-empty development_checks (or legacy verification_gates)",
      );
    } else {
      const failedCheck = checks.find(
        (check) => !check || typeof check !== "object" || check.pass !== true,
      );
      if (failedCheck) {
        errors.push("all implementation checks must have pass: true");
      }
    }
    if (data.tests && !Array.isArray(data.tests) && data.tests.passed !== true) {
      errors.push("tests.passed must be true when tests is an object");
    }
    if (
      Array.isArray(data.tests) &&
      data.tests.some(
        (test) =>
          test &&
          typeof test === "object" &&
          Object.prototype.hasOwnProperty.call(test, "passed") &&
          test.passed !== true,
      )
    ) {
      errors.push("all structured tests must have passed: true");
    }
    const impactOk =
      (data.impact && data.impact.verified === true) ||
      (data.blast && data.blast.verified === true);
    if (!impactOk) {
      errors.push(
        "impact.verified (or legacy blast.verified) must be true when impact verification is required",
      );
    }
    if (!data.drift_check || typeof data.drift_check !== "object") {
      errors.push("VERIFYING requires drift_check");
    } else if (data.drift_check.pass !== true) {
      errors.push("drift_check.pass must be true");
    }
  }

  // Provider execution, post-impact, and TDD measurement deliberately happen
  // after the fast state transition via `nexus verify`, which is the single
  // authoritative owner of the required tests, lint, typecheck, and build
  // ladder. The implementer's reported checks are development feedback only.
  // Sealed provider evidence is consumed by the later VERIFYING → REVIEWING
  // authorization gate.
}


/**
 * Decide whether a previously sealed impact analysis is still valid.
 *
 * The only admissible source is `state.impact` — an artifact this state machine
 * sealed into orchestrator-owned run state, which control-plane integrity
 * protects. A caller-supplied report, an inline sealed artifact, or a cache file
 * is forgeable (anyone who can write JSON can compute the same digests) and is
 * never reusable.
 *
 * "Fresh" means valid for the current identity, not recomputed. Any change to
 * HEAD, workspace content, target set, base, phase, change class, scope policy,
 * or analyzer version yields a different identity and forces recomputation.
 */
function reusableStateImpact(state, identity, ctx = {}, head = null) {
  if (ctx.force_recompute === true) return null;
  if (typeof identity !== "string" || identity.length === 0) return null;
  const prior = state?.impact;
  if (!prior || typeof prior !== "object") return null;
  if (!verifySealedArtifact(prior)) return null;
  if (prior.ok === false) return null;
  if (prior.impact_analyzer_version && typeof prior.index_stats?.complete !== "boolean") return null;
  if (prior.impact_identity !== identity) return null;
  if (!head || prior.worktree_head !== head) return null;
  // Optimization may reduce computation, never required evidence: an UNKNOWN or
  // untrusted prior analysis must not be recycled into a trusted gate input.
  if (prior.risk === "UNKNOWN") return null;
  return prior;
}

function graphEvidenceFor(report, head) {
  return sealImpactArtifact(
    {
      ok: report.ok !== false,
      trusted: report.trusted === true,
      quality: report.analysis_quality || "PRECISE",
      stale: false,
      fresh: true,
      freshness: report.graph_freshness || { valid: true },
      confidence: report.confidence ?? 0,
      graph_provider: report.provider || "nexus-impact",
    },
    head,
  );
}

/**
 * Revalidate impact via providers. Caller-supplied trusted labels are ignored.
 * Digests never establish authenticity — a report is either recomputed now, or
 * reused only because this state machine already sealed it for the exact same
 * measured identity (see `reusableStateImpact`).
 */
export function revalidateTransitionEvidence(to, ctx, providers, state = {}) {
  const worktree = ctx.worktree || state.worktree || process.cwd();
  const head = gitRevParse(worktree, "HEAD");
  const next = { ...ctx };
  const errors = [];

  if (to === "TASK_IMPACT_READY" || to === "IMPACT_READY") {
    if (providers?.impactProvider?.analyze) {
      const analyzeCtx = {
        worktree,
        reportPath: ctx.impact_path || ctx["impact-path"] || ctx.blast_path,
        base: ctx.base,
        change_class:
          ctx.change_class ||
          ctx.classification?.change_class ||
          state.classification?.change_class ||
          state.change_class,
        planned_targets:
          ctx.planned_targets || ctx.targets || ctx.allowed_files || ctx.files,
        // Never pass sealed inline report — digests are not provenance.
        files: ctx.files || ctx.changed_files,
        policy: ctx.policy,
      };
      const identity =
        typeof providers.impactProvider.computeIdentity === "function"
          ? providers.impactProvider.computeIdentity({
              ...analyzeCtx,
              worktree_head: head,
            })
          : null;
      const reused = reusableStateImpact(state, identity, ctx, head);
      if (reused) {
        next.impact = reused;
        next.blast = reused;
        next.graph = graphEvidenceFor(reused, head);
        next.impact_reused = true;
        next.impact_identity = identity;
        if (isAcceptablePreImpact(reused)) {
          next.require_post_impact = true;
        }
        return { ctx: next, errors };
      }
      const analyzed = providers.impactProvider.analyze({
        ...analyzeCtx,
        impact_identity: identity,
        force_recompute: true,
      });
      const report = analyzed?.report || analyzed;
      if (report && typeof report === "object") {
        const nextReport = { ...report };
        if (nextReport.confidence == null) nextReport.confidence = 0.85;
        if (!nextReport.schema_version) nextReport.schema_version = "1.0";
        if (nextReport.impact_identity == null && identity) {
          nextReport.impact_identity = identity;
        }
        next.impact = sealImpactArtifact(nextReport, head);
        next.blast = next.impact;
        next.graph = graphEvidenceFor(nextReport, head);
        next.impact_reused = false;
        next.impact_identity = nextReport.impact_identity || null;
        if (isAcceptablePreImpact(nextReport)) {
          next.require_post_impact = true;
        }
      } else {
        errors.push(
          `impact provider rejected artifact: ${analyzed?.error || "not ok"}`,
        );
      }
    } else if (providers?.blastProvider?.analyze) {
      const analyzed = providers.blastProvider.analyze({
        worktree,
        reportPath: ctx.blast_path || ctx.impact_path,
        files: ctx.files || ctx.changed_files,
        // Do not accept sealed inline blast as provenance.
      });
      const report = analyzed?.report || analyzed;
      if (report && typeof report === "object") {
        next.impact = sealImpactArtifact(
          {
            schema_version: "1.0",
            confidence: report.confidence ?? 0.85,
            ...report,
          },
          head,
        );
        next.blast = next.impact;
      } else {
        errors.push(
          `impact provider rejected artifact: ${analyzed?.error || "not ok"}`,
        );
      }
    } else if (ctx.impact || ctx.blast) {
      const report =
        ctx.impact?.report || ctx.impact || ctx.blast?.report || ctx.blast;
      if (report?.trusted === true) {
        errors.push(
          "impact trusted label rejected: provider revalidation required",
        );
        next.impact = {
          risk: "UNKNOWN",
          confidence: 0,
          trusted: false,
          fabricated: true,
        };
      }
    }
  }

  return { ctx: next, errors };

}


const ADVISOR_HARD_REASON = new Set([
  "PUBLIC_CONTRACT",
  "SECURITY_BOUNDARY",
  "MIGRATION",
  "DESTRUCTIVE_CHANGE",
  "ARCHITECTURAL_CHOICE",
  "MULTI_SUBSYSTEM",
  "HIGH_IMPACT",
  "UNKNOWN_IMPACT",
  "DEEP_PLANNING_DEPTH",
]);

function subagentTimeout(state, ctx, role) {
  const worktree = ctx?.worktree || state?.worktree;
  const runId = state?.run_id;
  if (!worktree || !runId) return null;
  const record = readSubagentTimeouts(worktree, runId, state?.current_unit || null)[role];
  if (!record || record.run_id !== runId || record.status !== "TIMED_OUT") return null;
  return record;
}

function planAdvisorTimedOut(state, ctx) {
  return subagentTimeout(state, ctx, "plan-advisor")?.status === "TIMED_OUT";
}

function taskVerificationPassed(state) {
  const status = state?.verification?.status || state?.verification_status;
  return state?.verification?.phase === "FINAL" ? false : status === "PASSED";
}

/**
 * A standing reviewer timeout on the current unit, while task verification has
 * passed and no review of that unit was supplied. The timeout settles the unit's
 * review. Whether the run then skips to final verification or moves on to the
 * next unit depends on the units still owed.
 */
function reviewerTimeoutRoute(state, from, ctx = {}) {
  if (from !== "VERIFYING" && from !== "REVIEWING") return null;
  if (!taskVerificationPassed(state)) return null;
  if (ctx.review_handoff || ctx.unified_handoff || ctx.request_changes_handoff) return null;
  const record = subagentTimeout(state, ctx, "reviewer");
  const unit = String(state?.current_unit || record?.unit || "");
  if (!record || !unit || !reviewerTimeoutStands(state, unit, record)) return null;
  const worktree = ctx.worktree || state.worktree || null;
  return {
    record,
    unit,
    owed: owedUnitIds(state, worktree, unit),
    next: nextOwedUnit(state, worktree, unit),
  };
}

function reviewerTimeoutAdvanceErrors(route, ctx = {}) {
  if (!route.next) {
    return [
      `reviewer timed out on ${route.unit} and no owed unit can start; advance to FINAL_VERIFYING only when every unit is settled`,
    ];
  }
  const errors = [];
  if (!(ctx.impact?.report || ctx.impact || ctx.blast)) {
    errors.push(
      "TASK_IMPACT_READY after a reviewer timeout requires fresh impact evidence for the next unit",
    );
  }
  const named = ctx.current_unit || ctx.next_unit;
  if (String(named || "") !== route.next.id) {
    errors.push(
      `reviewer timed out on ${route.unit}; the next unit is ${route.next.id}, so TASK_IMPACT_READY must name current_unit ${route.next.id}`,
    );
  }
  return errors;
}

function maySkipTaskReview(state, from, ctx) {
  if (from === "VERIFYING" && isDirectFastPath(state) && !directReviewRequired(state, ctx)) {
    return true;
  }
  const route = reviewerTimeoutRoute(state, from, ctx);
  return Boolean(route && route.owed.length === 0);
}

/**
 * @param {object} state run state
 * @param {string} to
 * @param {object} ctx evidence (cannot weaken policy)
 */
export function canTransition(state, to, ctx = {}) {
  const errors = [];
  const warnings = [];
  const from = state?.state;
  if (!from) return { ok: false, errors: ["missing current state"] };
  // Normalize legacy alias before unknown-state check
  if (to === "IMPACT_READY") to = "TASK_IMPACT_READY";
  if (!STATES.includes(to)) {
    return { ok: false, errors: [`unknown target state ${to}`] };
  }

  // Terminal states are immutable
  if (TERMINAL.has(from)) {
    return { ok: false, errors: [`${from} is terminal`] };
  }

  const policy = effectivePolicy(state, ctx);

  if (to === "BLOCKED") {
    if (!ctx.block_reason && !ctx.reason)
      errors.push("BLOCKED requires reason");
    if (!ctx.block_code && !ctx.code) {
      errors.push("BLOCKED requires classification code");
    }
    return { ok: errors.length === 0, errors };
  }

  if (to === "FAILED") {
    if (!ctx.reason && !ctx.block_reason) errors.push("FAILED requires reason");
    return { ok: errors.length === 0, errors };
  }

  // Normalize legacy IMPACT_READY alias (already done at top; keep idempotent)
  if (to === "IMPACT_READY") to = "TASK_IMPACT_READY";

  const allowed = new Set();
  if (from === "CREATED") allowed.add("BRAINSTORMING");
  if (from === "BRAINSTORMING") {
    allowed.add("WAITING_FOR_USER");
    allowed.add("PLANNED");
  }
  if (from === "WAITING_FOR_USER") allowed.add("BRAINSTORMING");
  if (from === "PLANNED") allowed.add("TASK_IMPACT_READY");
  if (from === "TASK_IMPACT_READY") allowed.add("IMPLEMENTING");
  if (from === "IMPLEMENTING") allowed.add("VERIFYING");
  if (from === "VERIFYING") {
    allowed.add("REVIEWING");
    if (ctx.verification_repair) allowed.add("TASK_IMPACT_READY");
  }
  if (from === "REVIEWING") {
    allowed.add("TASK_IMPACT_READY"); // REQUEST_CHANGES fix loop or next task
    if (!isDirectFastPath(state)) {
      allowed.add("FINAL_REVIEWING"); // last task APPROVED → whole-branch review
    }
    // A single-unit task review may be reused for final verification when
    // explicitly requested; direct mode always completes in-session without FINAL_REVIEWING.
    if (finalReviewReuseRequested(ctx) || isDirectFastPath(state)) {
      allowed.add("FINAL_VERIFYING");
    }
  }
  if (from === "FINAL_REVIEWING") {
    allowed.add("FINAL_VERIFYING"); // final-scope APPROVED
    allowed.add("TASK_IMPACT_READY"); // REQUEST_CHANGES on final review
  }
  if (from === "FINAL_VERIFYING") {
    allowed.add("COMPLETED");
    if (ctx.verification_repair) allowed.add("TASK_IMPACT_READY");
  }
  if (from === "BLOCKED") {
    const resumeTarget = state.blocked_from || state.resume_state;
    if (
      resumeTarget &&
      STATES.includes(resumeTarget) &&
      !TERMINAL.has(resumeTarget)
    ) {
      allowed.add(resumeTarget);
    }
  }
  if (from === "BRAINSTORMING" && isDirectFastPath(state)) {
    allowed.add("IMPLEMENTING");
  }
  const reviewTimeout = reviewerTimeoutRoute(state, from, ctx);
  if (reviewTimeout?.next) allowed.add("TASK_IMPACT_READY");
  if (maySkipTaskReview(state, from, ctx)) {
    allowed.add("FINAL_VERIFYING");
  }
  allowed.add("BLOCKED");
  allowed.add("FAILED");

  if (!allowed.has(to)) {
    if (to === "FINAL_VERIFYING" && reviewTimeout?.owed.length > 0) {
      errors.push(
        `reviewer timed out on ${reviewTimeout.unit}; ${reviewTimeout.owed.join(", ")} still owe${reviewTimeout.owed.length === 1 ? "s" : ""} an implementation pass, so FINAL_VERIFYING must wait (advance to TASK_IMPACT_READY for the next unit)`,
      );
    } else {
      errors.push(`illegal transition ${from} → ${to}`);
    }
    return { ok: false, errors };
  }

  if (to === "BRAINSTORMING") {
    // No evidence required — optional notes only
  }

  if (to === "WAITING_FOR_USER") {
    const q = ctx.question || ctx.user_question || ctx.clarifying_question;
    if (!q || (typeof q === "string" && !q.trim())) {
      errors.push("WAITING_FOR_USER requires a clarifying question");
    }
  }

  if (to === "PLANNED") {
    const planEvidence = revalidateCanonicalPlanEvidence(state, ctx);
    errors.push(...planEvidence.errors);
    const planCtx = planEvidence.ctx || ctx;
    const adminSkip = planEvidence.adminSkip === true;
    const planningMode =
      planningModeFromContext(planCtx, state) ||
      normalizePlanningMode(state.planning_mode, "compact");
    const advisor = planAdvisorEvidence(planCtx, state);
    const decision = resolvePlanAdvisorDecision(planCtx, state, planningMode);
    // An explicit compact claim cannot be used to dodge the challenge: if a
    // deterministic signal disqualifies compact planning, the mode itself is
    // invalid evidence.
    if (planningMode === "compact") {
      const compact = compactEligibility({
        ...planningEvidence(planCtx, state),
        planning_mode: undefined,
        planningMode: undefined,
      });
      if (compact.blocking_signals.length > 0) {
        errors.push(
          `compact planning is not admissible for this change: ${compact.blocking_signals.join(", ")}`,
        );
      }
    }
    const advisorTimedOut = planAdvisorTimedOut(state, ctx);
    const parallelAdvisor =
      state.fast_path?.advisor_parallel === true &&
      !(decision.reason_codes || []).some((code) => ADVISOR_HARD_REASON.has(code));
    if (decision.required && !advisor && !advisorTimedOut && !parallelAdvisor) {
      errors.push(
        `plan-advisor is required before PLANNED (${decision.reason_codes.join(", ")}); one independent plan-advisor handoff is missing`,
      );
    }
    const advisorCalls = planAdvisorCallsFromContext(planCtx, state);
    const requiredAdvisorCalls = planAdvisorCallCount(planningMode, {
      criticalDisagreement: hasCriticalPlanDisagreement(planCtx, advisor),
      decision,
    });
    // A challenge that is not required is still permitted: the advisor is
    // read-only, and voluntary caution must not become a gate failure. Compact
    // planning keeps its existing zero-call invariant.
    const allowedAdvisorCalls =
      decision.required || planningMode === "compact"
        ? requiredAdvisorCalls
        : Math.max(requiredAdvisorCalls, 1);
    if (advisorCalls > allowedAdvisorCalls) {
      errors.push(
        `planning mode ${planningMode} permits ${allowedAdvisorCalls} plan-advisor call(s); got ${advisorCalls}`,
      );
    }
    if (decision.required && advisorCalls < 1 && !advisorTimedOut && !parallelAdvisor) {
      errors.push(
        `plan-advisor is required before PLANNED (${decision.reason_codes.join(", ")}); no completed plan-advisor call was recorded`,
      );
    }
    if (planningMode === "compact" && advisorCalls > 0 && !advisorTimedOut) {
      errors.push("compact planning must not spend a plan-advisor call");
    }
    if (advisor && !advisorTimedOut) {
      const advisorSchema = validatePlanAdvisorHandoff(advisor);
      if (!advisorSchema.ok) {
        errors.push(
          `plan-advisor handoff schema invalid: ${advisorSchema.errors
            .map((error) => `${error.path} ${error.message}`)
            .join("; ")}`,
        );
      }
      if (advisor.agent !== "plan-advisor") {
        errors.push(
          `plan advisor handoff agent must be "plan-advisor" (got "${advisor.agent || "missing"}")`,
        );
      }
      if (advisor.read_only !== true || advisor.wrote_production_code === true) {
        errors.push("plan-advisor handoff must explicitly prove read_only=true and cannot write production code");
      }
      const diversity = validatePlanAdvisorModelDiversity({
        orchestratorModel:
          ctx.orchestrator_model || ctx.orchestratorModel || state.orchestrator_model,
        planAdvisorModel:
          advisor.model || ctx.plan_advisor_model || ctx.planAdvisorModel,
      });
      if (!diversity.ok) errors.push(diversity.error);
    }
    const planCheck = planEvidence.planCheck;
    if (!adminSkip && planCheck?.ok !== true) {
      errors.push(
        "PLANNED requires a passing deterministic plan-check report from the canonical PLAN.md",
      );
    }
    if (!adminSkip) errors.push(...plannedUnitCountErrors(planCtx));
  }

  if (to === "TASK_IMPACT_READY") {
    if ((from === "VERIFYING" || from === "FINAL_VERIFYING") && !reviewTimeout) {
      errors.push(...verificationRepairErrors(state, ctx));
    }
    // Fresh pre-impact required every time (including after REQUEST_CHANGES)
    const impact =
      ctx.impact?.report ||
      ctx.impact ||
      state.impact ||
      ctx.blast ||
      state.blast;
    const report = impact?.report || impact;
    if (reviewTimeout) {
      errors.push(...reviewerTimeoutAdvanceErrors(reviewTimeout, ctx));
    } else if (from === "REVIEWING" || from === "FINAL_REVIEWING") {
      // When coming from REVIEWING / FINAL_REVIEWING, require a new impact in ctx
      const fresh = ctx.impact?.report || ctx.impact || ctx.blast;
      if (!fresh) {
        errors.push(
          "TASK_IMPACT_READY after review requires fresh impact evidence (every implementer dispatch needs re-impact)",
        );
      }
      const reviewRaw =
        ctx.review_handoff ||
        ctx.unified_handoff ||
        ctx.request_changes_handoff ||
        state.last_review_handoff;
      if (!reviewRaw) {
        errors.push(
          `${from} → TASK_IMPACT_READY requires review_handoff (REQUEST_CHANGES or next-task APPROVED)`,
        );
      } else {
        const {
          ok,
          data,
          errors: he,
        } = normalizeAndValidateHandoff("reviewer", reviewRaw);
        if (!ok) {
          errors.push(
            `review handoff invalid: ${formatValidationErrors(he || [])} (run: nexus run handoff-template --role reviewer)`,
          );
        } else if (
          data.verdict !== "REQUEST_CHANGES" &&
          data.verdict !== "APPROVED"
        ) {
          errors.push(
            `${from} → TASK_IMPACT_READY requires REQUEST_CHANGES or APPROVED (next task), got ${data.verdict}`,
          );
        } else if (data.verdict === "REQUEST_CHANGES") {
          const unit = reviewUnitForFixLoop(state, data);
          const decision = fixLoopDecision({
            findings: data.findings || [],
            attempt: fixLoopAttemptsForUnit(state, unit),
            max_attempts: resolveMaxReviewRounds(state),
          });
          if (decision.action === "block") {
            errors.push(
              `FIX_LOOP_EXHAUSTED: ${unit} reached ${resolveMaxReviewRounds(state)} remediation attempt(s); transition to BLOCKED and reconcile instead of redispatching`,
            );
          }
        } else if (data.verdict === "APPROVED" && from === "FINAL_REVIEWING") {
          errors.push(
            "FINAL_REVIEWING APPROVED must go to FINAL_VERIFYING (use REQUEST_CHANGES for fix loops)",
          );
        } else if (data.verdict === "APPROVED" && !wantsNextTask(ctx, state)) {
          errors.push(
            "APPROVED review returning to TASK_IMPACT_READY requires next_task/more_tasks or a new current_unit",
          );
        } else if (data.verdict === "APPROVED") {
          if ((data.review_scope || "task") === "final") {
            errors.push(
              'next-task APPROVED must use review_scope "task"',
            );
          }
          const pkg = ctx.review_package || state.review_package;
          const adm = isApprovalAdmissible(data, state, {
            review_package: pkg,
            review_scope: "task",
          });
          if (!adm.ok) {
            errors.push(...adm.errors.map((e) => `approval not admissible: ${e}`));
          }
          errors.push(...bindReviewerHandoffErrors(data, state, "reviewer"));
          const packageCheck = assertReviewPackageBound(pkg, {
            scope: "task",
            worktree: ctx.worktree || state.worktree,
            state: {
              ...state,
              current_unit: data.unit_or_task || data.task_id || state.current_unit,
            },
            handoff: data,
          });
          if (!packageCheck.ok) {
            errors.push(
              ...packageCheck.errors.map((error) => `reviewer APPROVED: ${error}`),
            );
          }
        }
      }
    }
    if (report?.fabricated === true) {
      errors.push("TASK_IMPACT_READY rejects fabricated impact trust labels");
    }
    if (report?.trusted === true && !verifySealedArtifact(report)) {
      errors.push(
        "TASK_IMPACT_READY rejects unsealed trusted impact; provider revalidation required",
      );
    }
    const impactForGate =
      from === "REVIEWING" || from === "FINAL_REVIEWING" || reviewTimeout
        ? ctx.impact?.report || ctx.impact || ctx.blast || report
        : report;
    if (!impactForGate) {
      errors.push("TASK_IMPACT_READY requires impact provider result");
    } else {
      const normalized = {
        uncertainties: [],
        dimensions: {},
        confidence: impactForGate.confidence ?? 0,
        ...impactForGate,
      };
      if (!normalized.risk && normalized.level)
        normalized.risk = normalized.level;
      const v = validateImpactReport(normalized);
      if (!v.ok) {
        const bv = validateBlastReport(normalized);
        if (!bv.ok) {
          errors.push(
            `impact report invalid: ${formatValidationErrors(v.errors || [])}`,
          );
        }
      }
      if (
        isUnknownImpact(normalized) &&
        !isAcceptablePreImpact(normalized) &&
        !hasExplicitImpactVerification(
          ctx.impact_verification ||
            ctx.blast_verification ||
            ctx.verification_evidence ||
            state.impact_verification ||
            state.blast_verification,
        )
      ) {
        errors.push(
          "UNKNOWN impact analysis requires explicit impact_verification evidence before TASK_IMPACT_READY",
        );
      }
    }
  }

  if (to === "IMPLEMENTING" && from === "BRAINSTORMING" && isDirectFastPath(state)) {
    errors.push(...directImplementErrors(state, ctx));
    if (ctx.worktree && !gitRevParse(ctx.worktree, "HEAD")) {
      errors.push("direct IMPLEMENTING requires a Git baseline HEAD");
    }
  } else if (to === "IMPLEMENTING") {
    if (state.fast_path?.advisor_parallel === true) {
      const parallelAdvisor = planAdvisorEvidence(ctx, state);
      const parallelMode =
        planningModeFromContext(ctx, state) ||
        normalizePlanningMode(state.planning_mode, "compact");
      const parallelDecision = resolvePlanAdvisorDecision(ctx, state, parallelMode);
      const parallelHard = (parallelDecision.reason_codes || []).some((code) =>
        ADVISOR_HARD_REASON.has(code),
      );
      if (
        parallelDecision.required &&
        !parallelHard &&
        !parallelAdvisor &&
        !planAdvisorTimedOut(state, ctx)
      ) {
        errors.push(
          "IMPLEMENTING requires the parallel plan-advisor handoff or a TIMED_OUT record before coding starts",
        );
      }
    }
    if (
      (ctx.require_policy_snapshot === true ||
        (typeof ctx.worktree === "string" && ctx.worktree.trim())) &&
      !ctx.policy_snapshot
    ) {
      errors.push("IMPLEMENTING requires a pre-implementation policy snapshot");
    }
    if (!ctx.branch && !state.branch) {
      errors.push("IMPLEMENTING requires assigned branch");
    }
    const impact =
      ctx.impact?.report ||
      ctx.impact ||
      state.impact ||
      ctx.blast?.report ||
      ctx.blast ||
      state.blast;
    const report = impact?.report || impact;
    if (!report || !(report.risk || report.level)) {
      errors.push("IMPLEMENTING requires valid impact report");
    }
    // Invariant: impact must be bound to current unit / fresh for this dispatch
    if (
      state.impact_consumed_for_implement === true &&
      !ctx.impact &&
      !ctx.blast
    ) {
      errors.push(
        "IMPLEMENTING requires fresh impact — previous impact already consumed (re-run pre-impact)",
      );
    }
    const allowedFiles =
      ctx.allowed_files ||
      state.allowed_files ||
      ctx.implementer_context?.allowed_files ||
      state.implementer_context?.allowed_files ||
      report?.changed_files ||
      report?.planned_targets;
    const normalizedAllowed = Array.isArray(allowedFiles)
      ? allowedFiles.filter((f) => typeof f === "string" && f.trim())
      : [];
    if (normalizedAllowed.length === 0) {
      errors.push(
        "IMPLEMENTING requires non-empty allowed_files (persist scope before implementer dispatch)",
      );
    }
    if (
      isUnknownImpact(report) &&
      !isAcceptablePreImpact(report) &&
      !hasExplicitImpactVerification(
        state.impact_verification || state.blast_verification,
      )
    ) {
      errors.push(
        "IMPLEMENTING cannot proceed with UNKNOWN impact analysis without persisted impact_verification",
      );
    }
    const criteria = ctx.acceptance_criteria || ctx.acceptanceCriteria;
    if (!criteria || (Array.isArray(criteria) && criteria.length === 0)) {
      errors.push("IMPLEMENTING requires acceptance criteria");
    }
    // Identity binding: work must be authorized under a unit the plan declares,
    // so every approval can be traced back to planned intent. Checked here, at
    // the cheapest point, rather than as a surprise at COMPLETED.
    errors.push(...unitIdentityErrors(state, ctx));
    const drift = ctx.drift;
    if (!drift) {
      errors.push("IMPLEMENTING requires valid DriftReport evidence");
    } else {
      const dv = validateDriftReport(drift);
      if (!dv.ok) {
        errors.push(
          `drift report invalid: ${formatValidationErrors(dv.errors || [])}`,
        );
      } else if (!isPlanCommitAcceptable(drift)) {
        errors.push(`plan_commit not acceptable: drift ${drift.drift}`);
      }
      if (!drift.plan_commit && !state.plan_commit) {
        errors.push("drift/plan_commit must be recorded");
      }
      if (!drift.current_head && !ctx.current_head) {
        errors.push("drift current_head must be recorded");
      }
    }

    // A caller-supplied DriftReport cannot bind an arbitrary commit to a real
    // worktree. When a worktree is available, verify the exact HEAD and branch
    // before authorizing implementer dispatch and before persisting head_commit.
    // The CLI supplies the current worktree in transition evidence. Do not
    // reinterpret a legacy metadata path on state as a measurable checkout;
    // direct callers must opt into the identity check with ctx.worktree.
    const boundWorktree = ctx.worktree || null;
    const expectedHead = drift?.current_head || ctx.current_head || null;
    const expectedBranch = ctx.branch || state.branch || null;
    if (boundWorktree && expectedHead) {
      const actualHead = gitRevParse(boundWorktree, "HEAD");
      if (!actualHead) {
        errors.push("IMPLEMENTING rejected: current worktree HEAD is unavailable");
      } else if (actualHead !== expectedHead) {
        errors.push(
          `IMPLEMENTING rejected: worktree HEAD ${actualHead} does not match expected ${expectedHead}`,
        );
      }
    }
    if (boundWorktree && expectedBranch) {
      const actualBranch = gitCurrentBranch(boundWorktree);
      if (!actualBranch) {
        errors.push("IMPLEMENTING rejected: current worktree branch is unavailable");
      } else if (actualBranch !== expectedBranch) {
        errors.push(
          `IMPLEMENTING rejected: worktree branch ${actualBranch} does not match assigned branch ${expectedBranch}`,
        );
      }
    }
  }

  if (to === "VERIFYING") {
    const raw =
      ctx.implementer_handoff ||
      ctx.handoff ||
      (from === "BLOCKED" ? state.last_implementer_handoff : null);
    if (isDirectFastPath(state)) {
      const seal = ctx.direct_seal;
      if (raw || !seal?.commit || !Array.isArray(seal.files)) {
        errors.push("direct VERIFYING requires the CLI-measured direct seal and its file list");
      } else {
        const allowed = normalizeAllowedFiles(state.allowed_files, ctx.worktree || state.worktree);
        const extras = outOfScopePaths(seal.files, allowed);
        if (!allowed.length || extras.length) {
          errors.push(`direct VERIFYING exceeded the approved scope (${extras.join(", ")})`);
        }
        if (state.head_commit && state.head_commit !== seal.base_commit) {
          errors.push("direct VERIFYING seal base does not match the authorized HEAD");
        }
      }
    } else if (!raw) {
      errors.push("VERIFYING requires implementer handoff");
    } else if (raw) {
      const {
        ok,
        errors: he,
        data,
      } = normalizeAndValidateHandoff("implementer", raw);
      if (!ok) {
        errors.push(
          `implementer handoff invalid: ${formatValidationErrors(he || [])} (run: nexus run handoff-template --role implementer)`,
        );
      } else if (!["DONE", "DONE_WITH_CONCERNS"].includes(data.status)) {
        errors.push(`implementer status must be DONE*, got ${data.status}`);
      } else {
        errors.push(
          ...bindImplementerHandoffErrors(data, state, {
            worktree: ctx.worktree,
            require_new_commit: ctx.require_new_commit === true,
          }),
        );
        assertVerificationGates(data, { ...state, ...policy }, errors, ctx);
        const scopeLock = assertTransitionScopeLock({
          state,
          ctx,
          handoffData: data,
        });
        if (!scopeLock.ok) {
          errors.push(
            `scope lock check failed: ${scopeLock.code} (extras: ${(scopeLock.extras || []).join(", ")}) — ${scopeLock.message}. Fix: expand allowed_files in PLAN.md + re-run 'nexus impact --json' + 'nexus run transition --to TASK_IMPACT_READY', or add generated/ignored globs to .opencode/config/scope-policy.json`,
          );
        }
      }
    }
  }

  if (to === "REVIEWING") {
    if (!verificationPolicyExempt(state)) {
      assertCompletedVerification(state, ctx, errors, { phase: "TASK" });
    }
  }

  if (to === "FINAL_REVIEWING") {
    if (from !== "REVIEWING" && from !== "BLOCKED") {
      errors.push("FINAL_REVIEWING must follow REVIEWING");
    }
    const h =
      ctx.review_handoff || ctx.unified_handoff || state.last_review_handoff;
    const validated = validateReviewerApproval(h, state, ctx, {
      expectedScope: "task",
      label: "FINAL_REVIEWING",
    });
    errors.push(...validated.errors);
    if (wantsNextTask(ctx, state)) {
      errors.push(
        "FINAL_REVIEWING is only for the last task (omit next_task/more_tasks)",
      );
    }
    const high = unresolvedHighFromCtx(ctx, state);
    if (high.length > 0) {
      errors.push(
        `FINAL_REVIEWING blocked by unresolved findings: ${high.map((f) => f.id).join(", ")}`,
      );
    }
    // Convergence is checked here as well as at COMPLETED so an abandoned unit
    // is reported before a final reviewer call is spent on the branch.
    errors.push(
      ...convergenceErrors(convergenceState(state, ctx), {
        label: "FINAL_REVIEWING",
        reviewerTimeouts: reviewerTimeoutsForCompletion(state, ctx),
      }),
    );
  }

  if (to === "FINAL_VERIFYING") {
    const skipReview = maySkipTaskReview(state, from, ctx);
    const directSelfReview =
      from === "REVIEWING" &&
      isDirectFastPath(state) &&
      !ctx.review_handoff &&
      !ctx.unified_handoff &&
      !finalReviewReuseRequested(ctx);
    if (skipReview) {
      assertCompletedVerification(state, ctx, errors, { phase: "TASK" });
    } else if (directSelfReview) {
      assertCompletedVerification(state, ctx, errors, { phase: "TASK" });
      errors.push(...reviewerWorkspaceMutationErrors(ctx.worktree));
      const summary = String(
        ctx.self_review || ctx.direct_review_summary || ctx.summary || ctx.notes || "",
      ).trim();
      if (!summary) {
        errors.push(
          'direct self-review requires a brief summary: pass --json \'{"self_review":"..."}\'',
        );
      }
    } else {
    const reuse = from === "REVIEWING" && finalReviewReuseRequested(ctx);
    if (!reuse && from !== "FINAL_REVIEWING" && from !== "BLOCKED") {
      errors.push("FINAL_VERIFYING must follow FINAL_REVIEWING");
    }
    const h =
      ctx.review_handoff || ctx.unified_handoff || state.last_review_handoff;
    const validated = validateReviewerApproval(h, state, ctx, {
      expectedScope: reuse ? "task" : "final",
      label: reuse ? "SINGLE_UNIT_FINAL_REVIEW_REUSE" : "FINAL_VERIFYING",
    });
    errors.push(...validated.errors);
    if (reuse) {
      errors.push(
        ...convergenceErrors(convergenceState(state, ctx), {
          label: "FINAL_VERIFYING",
          reviewerTimeouts: reviewerTimeoutsForCompletion(state, ctx),
        }),
      );
      errors.push(
        ...singleUnitReuseErrors(
          state,
          ctx,
          validated.data,
          ctx.review_package || state.review_package,
        ),
      );
    }
    if (
      !reuse && from === "FINAL_REVIEWING" &&
      !state.last_task_review_handoff &&
      !ctx.task_review_handoff
    ) {
      // Entering FINAL_REVIEWING should have persisted last_task_review_handoff;
      // when resuming from BLOCKED, accept prior task approval on state.
      errors.push(
        "FINAL_VERIFYING requires a prior task-scope approval (last_task_review_handoff)",
      );
    }
    const high = unresolvedHighFromCtx(ctx, state);
    if (high.length > 0) {
      errors.push(
        `FINAL_VERIFYING blocked by unresolved findings: ${high.map((f) => f.id).join(", ")}`,
      );
    }
    }
  }

  if (to === "COMPLETED") {
    if (ctx.skip_final_verification === true) {
      errors.push("skip_final_verification is not allowed");
    }
    if (from !== "FINAL_VERIFYING" && from !== "BLOCKED") {
      errors.push("COMPLETED must follow FINAL_VERIFYING");
    }
    if (from === "FINAL_VERIFYING") {
      assertCompletedVerification(state, ctx, errors, { phase: "FINAL" });
    }
    // The convergence gate: the plan's intent must be demonstrably covered. A
    // run-scoped reviewer timeout is a terminal review outcome for its unit;
    // it is reported as a warning, never as silent coverage.
    const convergence = convergenceReport(state, {
      label: "COMPLETED",
      reviewerTimeouts: reviewerTimeoutsForCompletion(state, ctx),
    });
    errors.push(...convergence.errors);
    warnings.push(...convergence.warnings);
  }

  // The historical charge is recorded when the implementer handoff enters
  // VERIFYING.  Check the same budget here as well, before the orchestrator
  // receives a dispatch instruction, so it cannot start an agent that the
  // subsequent handoff transition is guaranteed to reject.
  if (to === "IMPLEMENTING") {
    const dispatchBudget = assertImplementerDispatchBudget(state, ctx);
    if (!dispatchBudget.ok) errors.push(...dispatchBudget.errors);
  }

  return { ok: errors.length === 0, errors, warnings };
}

function reviewerTimeoutsForCompletion(state, ctx) {
  const worktree = ctx?.worktree || state?.worktree;
  if (!worktree || !state?.run_id) return {};
  return readReviewerTimeouts(worktree, state.run_id, plannedUnitIds(state));
}

function getImplementerAgent(state, ctx = {}) {
  return (
    ctx.implementer_handoff?.agent ||
    ctx.last_implementer_handoff?.agent ||
    state?.last_implementer_handoff?.agent ||
    state?.implementer_agent ||
    "implementer"
  );
}

function canSelfApproveSafe(state, reviewData, ctx = {}) {
  const impl = getImplementerAgent(state, ctx);
  const rev = reviewData?.agent;
  return Boolean(impl && rev && impl === rev);
}

function unresolvedHighFromCtx(ctx, state) {
  const review =
    ctx.review_handoff || ctx.unified_handoff || state.last_review_handoff;
  const currentUnit = String(state.current_unit || state.current_task || "");
  const taskApproval =
    review?.review_scope === "task" ? review : state.last_task_review_handoff;
  const taskApprovalUnit = String(
    taskApproval?.unit_or_task || taskApproval?.task_id || "",
  );
  const pendingReviewUnit = String(
    state.pending_review_unit ||
      (state.last_review_handoff?.review_scope === "task"
        ? state.last_review_handoff.unit_or_task ||
            state.last_review_handoff.task_id
        : "") ||
      "",
  );
  const approvedFixReview =
    taskApproval?.verdict === "APPROVED" &&
    (taskApproval.review_scope || "task") === "task" &&
    currentUnit !== "" &&
    taskApprovalUnit === currentUnit &&
    pendingReviewUnit === currentUnit;
  const findings = [
    ...(ctx.findings || []),
    ...(state.findings || []),
    ...(ctx.integration_handoff?.findings || []),
    ...(review?.findings || []),
    ...(approvedFixReview ? [] : state.pending_review_findings || []),
    ...(approvedFixReview ? [] : state.last_review_handoff?.findings || []),
  ];
  return findings.filter(isBlockingFinding);
}

function reviewUnitForFixLoop(state = {}, handoff = {}) {
  return String(
    state.current_unit || handoff.unit_or_task || handoff.task_id || "current-unit",
  );
}

function fixLoopAttemptsForUnit(state = {}, unit) {
  const raw = state.fix_loop_attempts;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return 0;
  return Math.max(0, Math.floor(Number(raw[unit]) || 0));
}

function verificationRepairPhase(state = {}) {
  if (state.state === "VERIFYING") return "TASK";
  if (state.state === "FINAL_VERIFYING") return "FINAL";
  return null;
}

function hasExecutedFailedCheck(artifact) {
  return Array.isArray(artifact?.results) && artifact.results.some((result) =>
    result &&
    result.status !== "UNAVAILABLE" &&
    result.status !== "SKIPPED" &&
    result.timed_out !== true &&
    result.error_code == null &&
    result.signal == null &&
    result.pass === false &&
    result.exit_code != null,
  );
}

function verificationRepairErrors(state = {}, ctx = {}) {
  const phase = verificationRepairPhase(state);
  if (!phase) return [];

  const errors = [];
  const repair = ctx.verification_repair;
  const summary = state.verification || {};
  const artifact = phase === "FINAL" ? state.final_verification : state.provider_verification;
  const worktree = ctx.worktree || state.worktree;
  const head = gitRevParse(worktree, "HEAD");

  if (!repair || typeof repair !== "object") {
    errors.push(`${state.state} → TASK_IMPACT_READY requires verification_repair evidence`);
    return errors;
  }
  if (repair.phase !== phase) {
    errors.push(`verification repair phase mismatch (got ${repair.phase || "missing"}, want ${phase})`);
  }
  if (state.verification_status !== "FAILED" || summary.status !== "FAILED") {
    errors.push(`${state.state} repair requires persisted FAILED verification status`);
  }
  if (summary.phase !== phase) {
    errors.push(`verification repair requires ${phase} verification summary`);
  }
  if (!verifySealedArtifact(artifact) || artifact.ok !== false) {
    errors.push("verification repair requires a sealed failed verification artifact");
  }
  if (!head || artifact?.worktree_head !== head || summary.worktree_head !== head) {
    errors.push("verification repair requires failed evidence bound to current HEAD");
  }
  if (artifact?.workspace_integrity_available !== true || artifact?.workspace_clean !== true) {
    errors.push("verification repair requires an available clean workspace measurement");
  }
  if (summary.failure_reason !== "VERIFICATION_FAILED") {
    errors.push(
      `verification failure ${summary.failure_reason || "unknown"} is not eligible for automatic repair`,
    );
  }
  if (!hasExecutedFailedCheck(artifact)) {
    errors.push("verification repair requires at least one executed failed check");
  }
  if (
    !repair.artifact_digest ||
    repair.artifact_digest !== summary.artifact_digest ||
    repair.artifact_digest !== artifact?.artifact_digest
  ) {
    errors.push("verification repair artifact_digest does not match persisted failed evidence");
  }
  const attempts = Math.max(0, Math.floor(Number(state.verification_repair_attempts) || 0));
  if (attempts >= DEFAULT_MAX_VERIFICATION_REPAIR_ATTEMPTS) {
    errors.push(
      `VERIFICATION_REPAIR_EXHAUSTED: ${attempts} repair attempt(s) already used; transition to BLOCKED and reconcile`,
    );
  }
  return errors;
}

function resolveAgentCallBudget(state, ctx = {}, to = null) {
  const unitEvidence = unitCountEntries(to === "PLANNED" ? ctx : state);
  const counts = unitEvidence
    .map((entry) => entry.count)
    .filter((count) => count != null && count > 0);
  const units = counts.length > 0 ? Math.max(...counts) : 1;
  const planningAdvisorCalls = Math.max(
    Number(state.plan_advisor_calls) || 0,
    planAdvisorCallsFromContext(ctx, state),
  );
  const storedBudget = state.agent_call_budget;
  const staleDerivedBudget =
    storedBudget?.source === "v5-default-workflow" &&
    Number(storedBudget.units) !== units &&
    Number(storedBudget.max_calls) === Number(storedBudget.derived_max_calls);
  const budget = getAgentCallBudget({
    units,
    maxCalls: staleDerivedBudget ? undefined : storedBudget?.max_calls,
    planningAdvisorCalls,
  });
  const used = Number.isInteger(state.agent_calls_used) ? state.agent_calls_used : 0;
  return { used, budget };
}

function assertImplementerDispatchBudget(state, ctx = {}) {
  const { used, budget } = resolveAgentCallBudget(state, ctx, "IMPLEMENTING");
  if (used + 1 > budget.max_calls) {
    return {
      ok: false,
      errors: [
        `AGENT_CALL_BUDGET_EXCEEDED: used ${used}+1 > max ${budget.max_calls} (${budget.category}); do not dispatch implementer`,
      ],
    };
  }
  return { ok: true, used, budget };
}

function agentCallsForTransition(from, to, state, ctx) {
  // Charge when an agent phase completes / starts requiring a discrete agent call.
  if (to === "TASK_IMPACT_READY" && reviewerTimeoutRoute(state, from, ctx)) {
    return { count: 0, agent: null };
  }
  if (to === "PLANNED" && from === "BRAINSTORMING") {
    const count = planAdvisorCallsFromContext(ctx, state);
    return count > 0
      ? { count, agent: "plan-advisor" }
      : { count: 0, agent: null };
  }
  if (
    to === "FINAL_VERIFYING" &&
    maySkipTaskReview(state, from, ctx)
  ) {
    return { count: 0, agent: null };
  }
  if (to === "VERIFYING" && from === "IMPLEMENTING") {
    if (
      isDirectFastPath(state) &&
      !ctx.implementer_handoff &&
      !ctx.handoff
    ) {
      return { count: 0, agent: null };
    }
    return { count: 1, agent: "implementer" };
  }
  if (to === "FINAL_VERIFYING" && from === "REVIEWING") {
    // This is the task reviewer call; the final-review call is intentionally
    // absent because the task package is being reused under strict binding.
    return { count: 1, agent: "reviewer" };
  }
  if (
    to === "FINAL_VERIFYING" ||
    to === "FINAL_REVIEWING" ||
    (to === "TASK_IMPACT_READY" &&
      (from === "REVIEWING" || from === "FINAL_REVIEWING"))
  ) {
    const h =
      ctx.review_handoff || ctx.unified_handoff || state.last_review_handoff;
    if (h || to === "FINAL_VERIFYING" || to === "FINAL_REVIEWING") {
      return { count: 1, agent: "reviewer" };
    }
  }
  if (to === "IMPLEMENTING") {
    return { count: 0, agent: null };
  }
  return { count: 0, agent: null };
}

function assertAgentCallBudget(state, to, ctx = {}) {
  const from = state.state;
  const charge = agentCallsForTransition(from, to, state, ctx);
  if (!charge.count) {
    const { used, budget } = resolveAgentCallBudget(state, ctx, to);
    return { ok: true, used, budget };
  }

  const { used, budget } = resolveAgentCallBudget(state, ctx, to);
  if (used + charge.count > budget.max_calls) {
    return {
      ok: false,
      errors: [
        `AGENT_CALL_BUDGET_EXCEEDED: used ${used}+${charge.count} > max ${budget.max_calls} (${budget.category})`,
      ],
      used,
      budget,
      charge,
    };
  }
  return { ok: true, used: used + charge.count, budget, charge };
}

/**
 * Validate the implementer contract before any VERIFYING provider is run.
 * This prevents malformed handoffs from triggering tests or post-impact work.
 */
export function preflightImplementerHandoff(ctx = {}, state = null) {
  const raw =
    ctx.implementer_handoff ||
    ctx.handoff ||
    (state?.state === "BLOCKED" ? state.last_implementer_handoff : null);
  if (!raw) return ["VERIFYING requires implementer handoff"];
  const normalized = normalizeAndValidateHandoff("implementer", raw);
  const errors = normalized.ok
    ? []
    : [
        `implementer handoff invalid: ${formatValidationErrors(normalized.errors || [])} (run: nexus run handoff-template --role implementer)`,
      ];
  if (
    normalized.ok &&
    !["DONE", "DONE_WITH_CONCERNS"].includes(normalized.data?.status)
  ) {
    errors.push(
      `implementer status must be DONE*, got ${normalized.data?.status}`,
    );
  }
  return errors;
}

/**
 * Apply transition; returns { ok, state, errors }.
 */
export function transition(state, to, evidence = {}, providers = null) {
  const from = state?.state;
  const prov = providers || createDefaultProviders();
  let ctx = { ...evidence };
  if (to === "IMPACT_READY") to = "TASK_IMPACT_READY";

  if (
    to === "VERIFYING" &&
    !(isDirectFastPath(state) && !ctx.implementer_handoff && !ctx.handoff)
  ) {
    const preflightErrors = preflightImplementerHandoff(ctx, state);
    if (preflightErrors.length) {
      return {
        ok: false,
        state,
        errors: preflightErrors,
        blocked_from: state?.state || null,
        block_code: "INVALID_IMPLEMENTER_HANDOFF",
      };
    }
  }

  // Transitions authorize state only. Expensive post-impact, TDD, and test
  // execution are owned by the explicit, resumable `nexus verify` command.
  if (to === "TASK_IMPACT_READY") {
    const revalidated = revalidateTransitionEvidence(to, ctx, prov, state);
    ctx = revalidated.ctx;
    if (revalidated.errors.length) {
      return { ok: false, state, errors: revalidated.errors };
    }
  }

  let check = canTransition(state, to, ctx);
  if (!check.ok) return { ok: false, state, errors: check.errors };

  if (to === "PLANNED") {
    const revalidated = revalidateCanonicalPlanEvidence(state, ctx);
    ctx = revalidated.ctx;
    if (revalidated.errors.length) {
      return { ok: false, state, errors: revalidated.errors };
    }
    // Re-run the gate with the internally recomputed evidence so no caller
    // field can influence what is persisted by this transition.
    check = canTransition(state, to, ctx);
    if (!check.ok) return { ok: false, state, errors: check.errors };
  }

  const budgetCheck = assertAgentCallBudget(state, to, ctx);
  if (!budgetCheck.ok) {
    return { ok: false, state, errors: budgetCheck.errors };
  }

  let next = {
    ...state,
    state: to,
    updated_at: nowIso(),
    agent_calls_used: budgetCheck.used,
    agent_call_budget: budgetCheck.budget || state.agent_call_budget || null,
    transitions: [
      ...(state.transitions || []),
      {
        from: state.state,
        to,
        at: nowIso(),
        evidence: evidence.evidence_path || evidence.evidence || null,
        ...(budgetCheck.charge?.count
          ? {
              agent_calls: budgetCheck.charge.count,
              agent: budgetCheck.charge.agent,
            }
          : {}),
      },
    ],
  };
  if (typeof ctx.worktree === "string" && ctx.worktree.trim()) {
    next.worktree = ctx.worktree;
  }

  if (budgetCheck.charge?.count) {
    prov.telemetry?.emit?.({
      event: "agent_call",
      run_id: state.run_id,
      agent: budgetCheck.charge.agent,
      from: state.state,
      to,
      call_count: budgetCheck.charge.count,
      agent_calls_used: budgetCheck.used,
      budget_max: budgetCheck.budget?.max_calls,
    });
  }

  // PR6.D: measure how the reviewer used its command allowance. Sealed
  // deterministic evidence is meant to be consumed; a declared re-run of an
  // already-sealed passing command is recorded so replay stays observable.
  const reviewerHandoffForMetrics =
    ctx.review_handoff || ctx.unified_handoff || ctx.request_changes_handoff;
  if (reviewerHandoffForMetrics && typeof reviewerHandoffForMetrics === "object") {
    const commandPolicy = classifyReviewerCommands(
      reviewerHandoffForMetrics,
      ctx.review_package ||
        state.review_package ||
        state.provider_verification ||
        state.final_verification ||
        null,
    );
    next.last_review_command_policy = {
      version: commandPolicy.version,
      review_scope: reviewerHandoffForMetrics.review_scope || null,
      adversarial_command_count: commandPolicy.adversarial_command_count,
      duplicate_command_count: commandPolicy.duplicate_command_count,
      sealed_command_count: commandPolicy.sealed_command_count,
      duplicates: commandPolicy.duplicates,
    };
    prov.telemetry?.emit?.({
      event: "review_commands",
      run_id: state.run_id,
      from: state.state,
      to,
      kind: reviewerHandoffForMetrics.review_scope || "task",
      reviewer_adversarial_command_count: commandPolicy.adversarial_command_count,
      reviewer_duplicate_command_count: commandPolicy.duplicate_command_count,
    });
  }

  if (to === "BRAINSTORMING") {
    if (ctx.notes) next.brainstorm_notes = ctx.notes;
    const planningMode = planningModeFromContext(ctx, state);
    if (planningMode) next.planning_mode = planningMode;
    if (ctx.classification) next.classification = ctx.classification;
    if (ctx.change_class || ctx.changeClass) {
      next.change_class = ctx.change_class || ctx.changeClass;
    }
    const advisor = planAdvisorEvidence(ctx, state);
    if (advisor) {
      next.plan_advisor = advisor;
      next.plan_advisor_handoff = advisor;
    }
    // Decide the planning challenge as soon as brainstorm evidence exists, so
    // `nexus next` can route without an LLM judgement call.
    next.plan_advisor_decision = resolvePlanAdvisorDecision(ctx, state, planningMode);
    if (ctx.question || ctx.user_question) {
      next.last_user_question = ctx.question || ctx.user_question;
    }
  }
  if (to === "WAITING_FOR_USER") {
    next.last_user_question =
      ctx.question || ctx.user_question || ctx.clarifying_question || null;
  }
  if (to === "PLANNED") {
    const plannedUnits =
      ctx.plan_check?.execution_units ??
      ctx.plan_check?.tasks ??
      ctx.execution_units ??
      ctx.units ??
      ctx.tasks;
    if (Array.isArray(plannedUnits)) {
      next.execution_units = plannedUnits;
      next.units = plannedUnits;
      next.tasks = plannedUnits;
      next.task_count = plannedUnits.length;
    }
    // PR8: persist the plan's declared requirements alongside its units so the
    // trace ledger and the convergence gate read one durable source.
    const plannedRequirements =
      ctx.plan_check?.requirements ?? ctx.requirements ?? null;
    if (Array.isArray(plannedRequirements)) {
      next.requirements = plannedRequirements;
    }
    if (!Array.isArray(plannedUnits)) {
      const plannedCount = unitCountEntries(ctx)
        .map((entry) => entry.count)
        .find((count) => count != null);
      if (plannedCount != null) next.task_count = plannedCount;
    }
    const planningMode = planningModeFromContext(ctx, state);
    if (planningMode) next.planning_mode = planningMode;
    const advisor = planAdvisorEvidence(ctx, state);
    if (advisor) {
      next.plan_advisor = advisor;
      next.plan_advisor_handoff = advisor;
      next.plan_advisor_calls = planAdvisorCallsFromContext(ctx, state);
    } else {
      next.plan_advisor_calls = planAdvisorCallsFromContext(ctx, state);
    }
    // Persist the deterministic decision so a zero-advisor plan can be
    // explained later instead of looking like a skipped step.
    next.plan_advisor_decision = resolvePlanAdvisorDecision(ctx, state, planningMode);
    if (ctx.plan_check != null) next.plan_check = ctx.plan_check;
    if (ctx.change_class) next.change_class = ctx.change_class;
    if (ctx.tdd_required === true) next.tdd_required = true;
    else next.tdd_required = requiresTdd(next);
  }
  if (to === "TASK_IMPACT_READY") {
    const impact =
      ctx.impact?.report || ctx.impact || evidence.impact || ctx.blast;
    const report = impact?.report || impact;
    next.impact = report;
    next.blast = report; // legacy mirror
    next = applyImpactEscalation(next, report);
    next.require_post_impact = true;
    next.impact_consumed_for_implement = false;
    const verification =
      ctx.impact_verification ||
      ctx.blast_verification ||
      ctx.verification_evidence ||
      next.impact_verification;
    if (hasExplicitImpactVerification(verification)) {
      next.impact_verification = verification;
      next.blast_verification = verification;
    }
    if (ctx.current_unit || ctx.next_unit) {
      next.current_unit = ctx.next_unit || ctx.current_unit;
    }
    if (
      (state.state === "VERIFYING" || state.state === "FINAL_VERIFYING") &&
      !reviewerTimeoutRoute(state, state.state, ctx)
    ) {
      next.verification_repair_attempts =
        (Number(state.verification_repair_attempts) || 0) + 1;
      next.last_verification_repair = {
        phase: state.state === "FINAL_VERIFYING" ? "FINAL" : "TASK",
        artifact_digest: state.verification?.artifact_digest || null,
        attempt: next.verification_repair_attempts,
      };
      // A failed final verification invalidates all final-review reuse evidence.
      delete next.final_verification;
      delete next.final_post_impact;
      delete next.last_final_review_handoff;
      next.final_review_reused = false;
    }
    const reviewRaw =
      ctx.review_handoff || ctx.unified_handoff || ctx.request_changes_handoff;
    if (reviewRaw) {
      const { data } = normalizeAndValidateHandoff("reviewer", reviewRaw);
      next.last_review_handoff = data;
      if (data.verdict === "REQUEST_CHANGES") {
        next.pending_review_findings = data.findings || [];
        const unit = reviewUnitForFixLoop(state, data);
        next.pending_review_unit = unit;
        next.fix_loop_attempts = {
          ...(state.fix_loop_attempts && typeof state.fix_loop_attempts === "object"
            ? state.fix_loop_attempts
            : {}),
          [unit]: fixLoopAttemptsForUnit(state, unit) + 1,
        };
      } else if (data.verdict === "APPROVED") {
        next.pending_review_findings = null;
        next.pending_review_unit = null;
        next.last_task_review_handoff = data;
        next.review_package = ctx.review_package || state.review_package;
        const history = Array.isArray(state.task_history)
          ? [...state.task_history]
          : [];
        history.push(
          taskReviewHistoryEntry(
            state,
            data,
            ctx.review_package || state.review_package,
          ),
        );
        next.task_history = history;
      }
    }
  }
  if (to === "IMPLEMENTING") {
    if (ctx.policy_snapshot) {
      next.policy_snapshot = ctx.policy_snapshot;
      next.policy_snapshot_required = true;
    }
    if (from === "BRAINSTORMING" && isDirectFastPath(state)) {
      const plan = ctx.session_plan || ctx.sessionPlan || state.fast_path?.session_plan;
      if (plan) {
        next.fast_path = { ...(next.fast_path || state.fast_path || {}), session_plan: plan };
      }
      if (!ctx.current_unit && !state.current_unit) next.current_unit = "unit-1";
    }
    if (ctx.branch) next.branch = ctx.branch;
    if (ctx.current_unit) next.current_unit = ctx.current_unit;
    if (ctx.drift?.plan_commit) next.plan_commit = ctx.drift.plan_commit;
    if (ctx.drift?.current_head) next.head_commit = ctx.drift.current_head;
    if (ctx.current_head) next.head_commit = ctx.current_head;
    if (isDirectFastPath(state) && ctx.worktree) {
      next.head_commit = gitRevParse(ctx.worktree, "HEAD");
    }
    // Freeze run base once — whole-branch final review uses this forever.
    const preImplHead =
      (isDirectFastPath(state) && next.head_commit) ||
      ctx.drift?.current_head ||
      ctx.current_head ||
      next.head_commit ||
      state.head_commit ||
      null;
    if (!next.run_base_commit && !state.run_base_commit && preImplHead) {
      next.run_base_commit = preImplHead;
    } else if (state.run_base_commit) {
      next.run_base_commit = state.run_base_commit;
    }
    const criteria = ctx.acceptance_criteria || ctx.acceptanceCriteria;
    if (Array.isArray(criteria) && criteria.length > 0) {
      next.acceptance_criteria = criteria.map(String);
    }
    if (ctx.impact) next.impact = ctx.impact?.report || ctx.impact;
    if (ctx.blast) next.blast = ctx.blast?.report || ctx.blast;
    if (ctx.graph) next.graph = ctx.graph;
    if (!next.impact && next.blast) next.impact = next.blast;
    next.impact_consumed_for_implement = true;
    const resolvedAllowed =
      ctx.allowed_files ||
      evidence.allowed_files ||
      state.allowed_files ||
      ctx.implementer_context?.allowed_files ||
      evidence.implementer_context?.allowed_files ||
      next.impact?.changed_files ||
      next.impact?.planned_targets ||
      null;
    if (Array.isArray(resolvedAllowed) && resolvedAllowed.length > 0) {
      next.allowed_files = resolvedAllowed.filter(
        (f) => typeof f === "string" && f.trim(),
      );
    }
    if (ctx.implementer_context || evidence.implementer_context) {
      next.implementer_context =
        ctx.implementer_context || evidence.implementer_context;
    }
    // Attach pending review findings into implementer context for fix loops
    if (state.pending_review_findings?.length) {
      next.implementer_context = {
        ...(next.implementer_context || {}),
        review_findings: state.pending_review_findings,
      };
    }
  }
  if (to === "FINAL_REVIEWING") {
    const raw =
      ctx.review_handoff || ctx.unified_handoff || state.last_review_handoff;
    if (raw) {
      const { data } = normalizeAndValidateHandoff("reviewer", raw);
      next.last_task_review_handoff = data;
      next.last_review_handoff = data;
      if (data.verdict === "APPROVED") {
        next.pending_review_findings = null;
        next.pending_review_unit = null;
      }
      const history = Array.isArray(state.task_history)
        ? [...state.task_history]
        : [];
      history.push(
        taskReviewHistoryEntry(
          state,
          data,
          ctx.review_package || state.review_package,
        ),
      );
      next.task_history = history;
    }
    if (ctx.review_package) next.review_package = ctx.review_package;
    if (state.state === "REVIEWING" && isDirectFastPath(state)) {
      const summary = String(
        ctx.self_review || ctx.direct_review_summary || ctx.summary || ctx.notes || "",
      ).trim();
      if (summary) next.direct_self_review = summary;
    }
  }
  if (to === "FINAL_VERIFYING") {
    if (ctx.unified_handoff || ctx.review_handoff) {
      const raw = ctx.unified_handoff || ctx.review_handoff;
      const { data } = normalizeAndValidateHandoff("reviewer", raw);
      next.last_final_review_handoff = data;
      next.last_review_handoff = data;
      if (data.verdict === "APPROVED" && data.review_scope === "final") {
        next.pending_review_findings = null;
        next.pending_review_unit = null;
      }
    }
    if (ctx.review_package) next.review_package = ctx.review_package;
    if (state.state === "REVIEWING" && isDirectFastPath(state)) {
      const summary = String(
        ctx.self_review || ctx.direct_review_summary || ctx.summary || ctx.notes || "",
      ).trim();
      if (summary) next.direct_self_review = summary;
    }
    if (state.state === "REVIEWING" && finalReviewReuseRequested(ctx)) {
      next.final_review_reused = true;
      next.last_final_review_handoff = next.last_review_handoff;
      // The reuse route skips FINAL_REVIEWING, which is where a task approval is
      // normally recorded. Record it here too so the traceability ledger holds
      // every approval, whichever route the run took.
      const reused = next.last_review_handoff;
      if (reused?.verdict === "APPROVED" && (reused.review_scope || "task") === "task") {
        const history = Array.isArray(state.task_history) ? [...state.task_history] : [];
        const unit = String(
          state.current_unit || reused.unit_or_task || reused.task_id || "",
        );
        if (!history.some((entry) => String(entry?.id || "") === unit)) {
          history.push(
            taskReviewHistoryEntry(state, reused, ctx.review_package || state.review_package),
          );
          next.task_history = history;
        }
      }
    }
    delete next.final_verification;
    delete next.final_post_impact;
    next.verification_status = "PENDING";
    next.verification = {
      status: "PENDING",
      phase: "FINAL",
      worktree_head: gitRevParse(ctx.worktree || state.worktree, "HEAD"),
      started_at: null,
      completed_at: null,
      plan_digest: null,
      configuration_digest: null,
      artifact_path: null,
      artifact_digest: null,
      current_step: 0,
      total_steps: 0,
      completed_steps: 0,
    };
  }
  if (to === "VERIFYING") {
    const raw =
      ctx.implementer_handoff ||
      ctx.handoff ||
      (from === "BLOCKED" ? state.last_implementer_handoff : null);
    if (raw) {
      const { data } = normalizeAndValidateHandoff("implementer", raw);
      next.last_implementer_handoff = data;
      if (data.commit) next.implementer_commit = data.commit;
    } else if (ctx.direct_seal?.commit) {
      next.implementer_commit = ctx.direct_seal.commit;
      next.head_commit ||= ctx.direct_seal.base_commit;
      next.run_base_commit ||= state.private_baseline?.commit || next.head_commit;
    }
    // Never carry evidence forward from a previous implementation attempt.
    // The new lifecycle only accepts artifacts written by `nexus verify` at
    // this exact implementation HEAD.
    delete next.provider_verification;
    delete next.post_impact;
    delete next.tdd_evidence;
    next.require_post_impact = true;
    next.verification_status = "PENDING";
    next.verification = {
      status: "PENDING",
      phase: "TASK",
      worktree_head:
        next.implementer_commit || gitRevParse(ctx.worktree || state.worktree, "HEAD"),
      started_at: null,
      completed_at: null,
      plan_digest: null,
      configuration_digest: null,
      artifact_path: null,
      artifact_digest: null,
      current_step: 0,
      total_steps: 0,
      completed_steps: 0,
    };
  }

  if (to === "BLOCKED") {
    next.blocked_from =
      state.state === "BLOCKED" ? state.blocked_from || "BLOCKED" : state.state;
    // Ignore caller-forged resume_state — resume only to blocked_from.
    next.resume_state = next.blocked_from;
    next.block_reason =
      ctx.block_reason ||
      ctx.reason ||
      evidence.block_reason ||
      evidence.reason ||
      null;
    next.block_code =
      ctx.block_code ||
      ctx.code ||
      evidence.block_code ||
      evidence.code ||
      null;
  }

  prov.telemetry.emit({
    event: "transition",
    from: state.state,
    to,
    run_id: state.run_id,
    time: nowIso(),
  });

  return {
    ok: true,
    state: next,
    errors: [],
    ...(check.warnings?.length ? { warnings: check.warnings } : {}),
  };
}

export { effectivePolicy, maxReview, assertScopeLock, assertTransitionScopeLock };
