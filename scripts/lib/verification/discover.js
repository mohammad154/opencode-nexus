/**
 * Discover verification commands for a worktree.
 * Steps use {command, args} and must be executed with shell:false.
 */
import fs from "fs";
import path from "path";
import { spawnSync } from "node:child_process";
import { fullSuiteForcingReasons, verificationLadder } from "./compare.js";
import {
  isIgnoredPath,
  loadScopePolicy,
  matchingIgnorePattern,
  normalizeRelativePath,
} from "../path-filter.js";
import { validateContainedPath } from "../filesystem-boundary.js";

const BINARY_EXTENSIONS = new Set([
  ".7z",
  ".a",
  ".bin",
  ".class",
  ".dll",
  ".dylib",
  ".eot",
  ".exe",
  ".gif",
  ".gz",
  ".ico",
  ".jar",
  ".jpeg",
  ".jpg",
  ".pdf",
  ".png",
  ".so",
  ".tar",
  ".wasm",
  ".webp",
  ".woff",
  ".woff2",
  ".zip",
]);

const TEXT_TARGET_EXTENSIONS = new Set([
  ".c",
  ".cc",
  ".cpp",
  ".cjs",
  ".css",
  ".go",
  ".h",
  ".hpp",
  ".java",
  ".js",
  ".json",
  ".jsx",
  ".mjs",
  ".py",
  ".rb",
  ".rs",
  ".sh",
  ".sql",
  ".swift",
  ".ts",
  ".tsx",
  ".vue",
]);

function isGeneratedPath(rel) {
  const normalized = rel.replace(/\\/g, "/");
  return (
    /(^|\/)(?:generated|generated-files|artifacts)(?:\/|$)/i.test(normalized) ||
    /(^|\/)(?:generated|generated[-_]\w+)[^.\/]*\.[^.\/]+$/i.test(normalized) ||
    /\.(?:generated|gen|min|bundle)\.[^.]+$/i.test(normalized) ||
    /\.(?:map|lock)$/i.test(normalized)
  );
}

function hasCmd(bin) {
  if (!bin || typeof bin !== "string") return false;
  if (/[\\/]/.test(bin) || bin.includes("\0")) return false;
  try {
    const finder = process.platform === "win32" ? "where" : "which";
    const r = spawnSync(finder, [bin], {
      encoding: "utf8",
      timeout: 3000,
    });
    return r.status === 0;
  } catch {
    return false;
  }
}

/** Reject path traversal and shell metacharacters in related test paths. */
export function isSafeRelPath(rel) {
  if (!rel || typeof rel !== "string") return false;
  if (rel.includes("\0")) return false;
  const normalized = rel.replace(/\\/g, "/");
  if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) return false;
  if (normalized.split("/").includes("..")) return false;
  if (/[;&|`$<>(){}!]/.test(normalized)) return false;
  return true;
}

function targetValue(value) {
  return typeof value === "string" ? value : value?.path || value?.file || "";
}

/**
 * Resolve a candidate verification target to a safe, existing text source.
 * This is intentionally stricter than shell safety: a safe path can still be
 * a runtime artifact, binary, generated file, or missing file.
 */
export function resolveVerificationTarget(worktree, value, options = {}) {
  const raw = targetValue(value);
  if (!isSafeRelPath(raw)) {
    return { ok: false, path: String(raw || ""), reason: "unsafe_path" };
  }
  const rel = normalizeRelativePath(raw);
  if (!rel) return { ok: false, path: raw, reason: "unsafe_path" };
  const policy = options.policy || loadScopePolicy(worktree);
  const ignoredPattern = isIgnoredPath(rel, policy.ignored_patterns)
    ? matchingIgnorePattern(rel, policy.ignored_patterns) || "project_path_policy"
    : null;
  if (ignoredPattern) {
    return { ok: false, path: rel, reason: "ignored", pattern: ignoredPattern };
  }
  if (isGeneratedPath(rel)) {
    return { ok: false, path: rel, reason: "generated_target" };
  }
  const ext = path.extname(rel).toLowerCase();
  if (BINARY_EXTENSIONS.has(ext)) {
    return { ok: false, path: rel, reason: "binary_target" };
  }
  if (!TEXT_TARGET_EXTENSIONS.has(ext)) {
    return { ok: false, path: rel, reason: "unsupported_target" };
  }
  const abs = path.resolve(worktree, rel);
  const boundary = validateContainedPath(worktree, abs, {
    allowMissing: false,
    rejectSymlinks: true,
  });
  if (!boundary.ok) {
    const reason =
      boundary.reason === "outside_root" ? "outside_worktree" : boundary.reason;
    return { ok: false, path: rel, reason };
  }
  if (!boundary.exists || !fs.existsSync(abs)) {
    return { ok: false, path: rel, reason: "missing_target" };
  }

  const realAbs = boundary.realpath;
  try {
    if (!fs.statSync(realAbs).isFile()) {
      return { ok: false, path: rel, reason: "not_a_file" };
    }
    const sample = fs.readFileSync(realAbs).subarray(0, 4096);
    if (sample.includes(0)) {
      return { ok: false, path: rel, reason: "binary_target" };
    }
  } catch {
    return { ok: false, path: rel, reason: "unreadable_target" };
  }
  return { ok: true, path: rel };
}

/** Resolve and de-duplicate related/impacted verification targets. */
export function resolveVerificationTargets(worktree, values = [], options = {}) {
  const policy = options.policy || loadScopePolicy(worktree);
  const targets = [];
  const ignored = [];
  const seen = new Set();
  for (const value of Array.isArray(values) ? values : []) {
    const resolved = resolveVerificationTarget(worktree, value, { policy });
    if (!resolved.ok) {
      if (resolved.path) ignored.push(resolved);
      continue;
    }
    if (!seen.has(resolved.path)) {
      seen.add(resolved.path);
      targets.push(resolved.path);
    }
  }
  return { targets, ignored };
}

function targetFromStep(step) {
  if (step?.target) return step.target;
  if (step?.id?.startsWith("related:")) return step.id.slice("related:".length);
  const args = Array.isArray(step?.args) ? step.args : [];
  const marker = args.indexOf("--");
  if (marker >= 0) return args[marker + 1] || "";
  return "";
}

export function isTargetedVerificationStep(candidate) {
  const marker = Array.isArray(candidate?.args)
    ? candidate.args.indexOf("--")
    : -1;
  const explicitArgTarget =
    candidate?.kind === "test" &&
    marker >= 0 &&
    typeof candidate.args[marker + 1] === "string" &&
    !candidate.args[marker + 1].startsWith("-");
  return (
    candidate?.kind === "targeted-test" ||
    candidate?.id?.startsWith("related:") ||
    Boolean(candidate?.target) ||
    explicitArgTarget
  );
}

function canonicalizeTargetedStep(candidate, target) {
  const args = Array.isArray(candidate?.args) ? candidate.args : [];
  const marker = args.indexOf("--");
  const command = path.basename(String(candidate?.command || "")).toLowerCase();
  if (command === "go" || command === "go.exe") {
    return { ...candidate, args: ["test", goTestPackage(target.path)], target: target.path };
  }
  // The first -- is the explicit boundary used by package runners. Discard
  // every unvalidated positional argument after it and insert only the path
  // that was resolved and checked above.
  let canonicalArgs;
  if (marker >= 0) {
    canonicalArgs = [...args.slice(0, marker + 1), target.path];
  } else {
    // Without an explicit delimiter there is no safe way to distinguish
    // positional paths from runner-specific arguments. Preserve only the
    // package script selector for the common package runners; all other
    // targeted commands receive the validated path as their sole argument.
    const packageRunner = new Set(["npm", "pnpm", "yarn", "bun"]).has(command);
    canonicalArgs =
      packageRunner && typeof args[0] === "string"
        ? [args[0], "--", target.path]
        : [target.path];
  }
  return { ...candidate, args: canonicalArgs, target: target.path };
}

/** Remove invalid targeted steps from caller-supplied or discovered plans. */
export function filterVerificationPlan(worktree, plan = {}, options = {}) {
  const policy = options.policy || loadScopePolicy(worktree);
  const steps = [];
  const goPackages = new Set();
  const ignored_targets = Array.isArray(plan.ignored_targets)
    ? [...plan.ignored_targets]
    : [];
  for (const candidate of Array.isArray(plan.steps) ? plan.steps : []) {
    if (!isTargetedVerificationStep(candidate)) {
      steps.push(candidate);
      continue;
    }
    const target = resolveVerificationTarget(worktree, targetFromStep(candidate), {
      policy,
    });
    if (!target.ok) {
      ignored_targets.push(target);
      continue;
    }
    const step = canonicalizeTargetedStep(candidate, target);
    if (/^go(?:\.exe)?$/i.test(path.basename(step.command || ""))) {
      const pkg = step.args[1];
      if (goPackages.has(pkg)) continue;
      goPackages.add(pkg);
    }
    steps.push(step);
  }
  return { ...plan, steps, ignored_targets };
}

function step(id, command, args, kind, extra = {}) {
  return { id, command, args: [...args], kind, ...extra };
}

function isRelatedTestStep(candidate) {
  return (
    candidate?.kind === "targeted-test" ||
    Boolean(candidate?.id && String(candidate.id).startsWith("related:"))
  );
}

function isExecutableStep(candidate) {
  return candidate?.status !== "UNAVAILABLE" && Boolean(candidate?.command);
}

/**
 * Resolve which ladder levels actually apply to a discovered step list.
 *
 * A ladder level is required when it is in `levels`. A `fallback_levels` entry
 * becomes required only when the ladder has no executable targeted evidence —
 * or when an explicit forcing condition applies. This is the fail-closed half
 * of the LOW ladder: dropping `full_tests` from the defaults must never leave a
 * project with zero executable checks.
 */
export function resolveLadderLevels(steps, options = {}) {
  const risk = options.risk || options.risk_tier;
  const ladder = verificationLadder(risk);
  const levels = new Set(ladder.levels || []);
  const forcing = fullSuiteForcingReasons({
    ...options,
    risk: risk || options.risk,
    require_full: ladder.require_full === true || options.require_full === true,
  });
  const hasTargetedEvidence = (Array.isArray(steps) ? steps : []).some(
    (candidate) => isRelatedTestStep(candidate) && isExecutableStep(candidate),
  );
  const fallbackReasons = [];
  if (!hasTargetedEvidence) fallbackReasons.push("no_targeted_evidence");
  const applyFallback = fallbackReasons.length > 0 || forcing.length > 0;
  if (applyFallback) {
    for (const level of ladder.fallback_levels || []) levels.add(level);
  }
  if (forcing.length > 0) levels.add("full_tests");
  return {
    ladder,
    levels,
    require_full: ladder.require_full === true || forcing.length > 0,
    forcing_reasons: forcing,
    fallback_reasons: applyFallback ? [...fallbackReasons, ...forcing] : [],
    targeted_evidence: hasTargetedEvidence,
  };
}

/**
 * Apply the ladder and return both the surviving steps and the decision that
 * produced them. `ladder.skipped_full_tests` with an empty `forcing_reasons`
 * and `targeted_evidence: true` is the auditable record that the full suite was
 * deliberately not repeated, rather than silently lost.
 */
export function applyLadder(steps, options = {}) {
  const risk = options.risk || options.risk_tier ||
    (options.require_full === true || options.force_full_tests === true ? "UNKNOWN" : null);
  if (!risk) {
    return {
      steps,
      ladder: {
        risk: null,
        levels: null,
        require_full: null,
        forcing_reasons: [],
        fallback_reasons: [],
        targeted_evidence: null,
        skipped_full_tests: false,
      },
    };
  }
  const resolved = resolveLadderLevels(steps, options);
  const { levels, require_full: requireFull } = resolved;

  const filtered = steps.filter((s) => {
    if (isRelatedTestStep(s)) {
      return levels.has("related_tests");
    }
    if (s.kind === "test" || s.id === "test") {
      return levels.has("full_tests") || requireFull === true;
    }
    if (s.kind === "lint" || s.id === "lint" || s.id === "vet") {
      return levels.has("lint");
    }
    if (s.kind === "typecheck" || s.id === "typecheck" || s.id === "check") {
      return levels.has("typecheck");
    }
    if (s.kind === "build" || s.id === "build") {
      return levels.has("build");
    }
    return true;
  });

  const offeredFullSuite = steps.some((s) => s.kind === "test" || s.id === "test");
  const keptFullSuite = filtered.some((s) => s.kind === "test" || s.id === "test");
  return {
    steps: filtered,
    ladder: {
      risk: String(risk).toUpperCase(),
      levels: [...levels].sort(),
      require_full: requireFull,
      forcing_reasons: resolved.forcing_reasons,
      fallback_reasons: resolved.fallback_reasons,
      targeted_evidence: resolved.targeted_evidence,
      skipped_full_tests: offeredFullSuite && !keptFullSuite,
    },
  };
}

function goTestPackage(target) {
  const directory = path.posix.dirname(target);
  return directory === "." ? "." : `./${directory}`;
}

function relatedTestSteps(ecosystem, targets = []) {
  const steps = [];
  const goPackages = new Set();
  for (const rel of targets) {
    const id = `related:${rel}`;
    if (ecosystem === "node") {
      steps.push(step(id, "npm", ["test", "--", rel], "targeted-test", { target: rel }));
    } else if (ecosystem === "python") {
      steps.push(step(id, "pytest", [rel], "targeted-test", { target: rel }));
    } else if (ecosystem === "go") {
      if (!rel.endsWith("_test.go")) continue;
      const pkg = goTestPackage(rel);
      if (goPackages.has(pkg)) continue;
      goPackages.add(pkg);
      steps.push(step(id, "go", ["test", pkg], "targeted-test", { target: rel }));
    } else if (ecosystem === "rust") {
      steps.push(step(id, "cargo", ["test", "--", rel], "targeted-test", { target: rel }));
    }
  }
  return steps;
}

export function discoverVerification(worktree, options = {}) {
  const steps = [];
  const policy = options.policy || loadScopePolicy(worktree);
  const relatedResolution = resolveVerificationTargets(
    worktree,
    options.related_tests || [],
    { policy },
  );
  const finish = (ecosystem, candidateSteps) => {
    const applied = applyLadder(candidateSteps, options);
    return {
      ecosystem,
      steps: applied.steps,
      ladder: applied.ladder,
      related_tests: relatedResolution.targets,
      ignored_targets: relatedResolution.ignored,
      policy_digest: policy.policy_digest || null,
    };
  };
  const pkgPath = path.join(worktree, "package.json");
  if (fs.existsSync(pkgPath)) {
    let pkg = {};
    try {
      pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    } catch {
      pkg = {};
    }
    const scripts = pkg.scripts || {};
    if (scripts.test) steps.push(step("test", "npm", ["test"], "test"));
    if (scripts.lint) steps.push(step("lint", "npm", ["run", "lint"], "lint"));
    if (scripts.typecheck) {
      steps.push(step("typecheck", "npm", ["run", "typecheck"], "typecheck"));
    }
    if (scripts.build) {
      steps.push(step("build", "npm", ["run", "build"], "build"));
    }
    steps.push(...relatedTestSteps("node", relatedResolution.targets));
    return finish("node", steps);
  }

  if (
    fs.existsSync(path.join(worktree, "pyproject.toml")) ||
    fs.existsSync(path.join(worktree, "pytest.ini"))
  ) {
    return finish("python", [
      step("test", "pytest", [], "test"),
      step(
        "lint",
        "ruff",
        ["check", "."],
        "lint",
        hasCmd("ruff") ? {} : { status: "UNAVAILABLE" },
      ),
      step(
        "typecheck",
        "mypy",
        ["."],
        "typecheck",
        hasCmd("mypy") ? {} : { status: "UNAVAILABLE" },
      ),
      ...relatedTestSteps("python", relatedResolution.targets),
    ]);
  }
  if (fs.existsSync(path.join(worktree, "Cargo.toml"))) {
    return finish("rust", [
      step("test", "cargo", ["test"], "test"),
      step("check", "cargo", ["check"], "typecheck"),
      ...relatedTestSteps("rust", relatedResolution.targets),
    ]);
  }
  if (fs.existsSync(path.join(worktree, "go.mod"))) {
    return finish("go", [
      step("test", "go", ["test", "./..."], "test"),
      step("vet", "go", ["vet", "./..."], "lint"),
      ...relatedTestSteps("go", relatedResolution.targets),
    ]);
  }

  return finish("generic", [
    step("noop", "true", [], "generic", { status: "UNAVAILABLE" }),
  ]);
}

export { hasCmd };
