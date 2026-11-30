/**
 * Nexus Impact Engine — on-demand evidence (git + AST + imports + tests + risk/confidence).
 */
import { collectGitEvidence } from "./git.js";
import { buildImportIndex } from "./imports.js";
import { collectChangedSymbols, collectDependents } from "./references.js";
import { discoverRelatedTests, discoverAffectedPackages } from "./tests.js";
import { computeConfidence, verificationModeForConfidence } from "./confidence.js";
import { computeRisk } from "./risk.js";
import { languageForPath, adapterSupports } from "./adapters.js";
import {
  filterPathEntries,
  loadScopePolicy,
  PATH_FILTER_VERSION,
} from "../path-filter.js";

export function analyzeImpact(worktree, options = {}) {
  const policy = options.policy || loadScopePolicy(worktree);
  let git = collectGitEvidence(worktree, {
    base: options.base || "HEAD",
    ignoredPatterns: policy.ignored_patterns,
    policy,
  });
  if (!git.ok) {
    return {
      ok: false,
      schema_version: "1.0",
      error: git.error || "git evidence failed",
      risk: "UNKNOWN",
      confidence: 0,
      trusted: false,
      analysis_quality: "UNKNOWN",
      analysis_complete: false,
    };
  }

  const plannedTargetEntries = normalizePlannedTargets(
    options.planned_targets ||
      options.targets ||
      options.allowed_files ||
      options.files,
  );
  const plannedFilter = filterPathEntries(plannedTargetEntries, {
    ignoredPatterns: policy.ignored_patterns,
    worktree,
  });
  const plannedTargets = plannedFilter.included;
  const ignoredFiles = dedupeIgnored([
    ...(git.ignored_files || []),
    ...plannedFilter.ignored,
  ]);
  const hasDiff = (git.changed_files || []).length > 0;
  const preImpact = !hasDiff && plannedTargets.length > 0;
  if (preImpact) {
    git = {
      ...git,
      changed_files: plannedTargets.map((path) => ({
        status: "M",
        path,
        planned: true,
      })),
      pre_impact: true,
      phase: "pre",
    };
  } else if (options.phase === "post" || options.post_impact === true) {
    git = { ...git, phase: "post" };
  }

  const changedPaths = (git.changed_files || []).map((f) => f.path);
  const index = buildImportIndex(worktree, {
    // Index changed files + a bounded walk for importers
    changedFiles: changedPaths,
    persistCache: options.persistCache !== false,
    policy,
    ignoredPatterns: policy.ignored_patterns,
  });

  const changed_symbols = collectChangedSymbols(git, index);
  const { direct_dependents, transitive_dependents } = collectDependents(
    git,
    index,
    changed_symbols,
    worktree,
  );
  const related_tests = discoverRelatedTests(worktree, {
    changed_files: git.changed_files,
    direct_dependents,
    ignoredPatterns: policy.ignored_patterns,
    policy,
  });
  const affected_packages = discoverAffectedPackages(worktree, git.changed_files);

  let unsupportedFiles = 0;
  for (const p of changedPaths) {
    const lang = languageForPath(p);
    if (!adapterSupports(lang) && lang !== "unknown") {
      unsupportedFiles += 1;
    }
  }

  const parseErrors = git.changed_files.filter(({ path, status }) =>
    status !== "D" && (index.byFile?.[path]?.error || index.byFile?.[path]?.parseError)
  ).length;
  const analysisComplete = index.stats.complete && parseErrors === 0;

  const confidence = computeConfidence({
    gitOk: true,
    unsupportedFiles,
    totalFiles: Math.max(1, changedPaths.length),
    hasDiff: hasDiff && !preImpact,
    preImpact,
    cacheComplete: index.stats.complete,
    parseErrors,
  });

  const missing_tests =
    changedPaths.some((p) => /\.(js|ts|mjs|cjs)$/.test(p) && !p.includes("test")) &&
    related_tests.length === 0;

  const riskInfo = computeRisk({
    changed_files: git.changed_files,
    ignored_files: ignoredFiles,
    changed_symbols,
    direct_dependents,
    confidence,
    change_class: options.change_class || options.changeClass,
    missing_tests,
    added_lines: git.added_lines,
    deleted_lines: git.deleted_lines,
  });

  const quality = unsupportedFiles > 0 || !analysisComplete ? "CONSERVATIVE" : "PRECISE";

  const verification_mode = verificationModeForConfidence(confidence);

  return {
    ok: true,
    schema_version: "1.0",
    provider: "nexus-impact",
    graph_provider: "nexus-impact", // compat for policy helpers during migration
    base_commit: git.base_commit,
    head_commit: git.head_commit,
    worktree_head: git.head_commit,
    changed_files: git.changed_files,
    ignored_files: ignoredFiles,
    added_lines: git.added_lines,
    deleted_lines: git.deleted_lines,
    changed_symbols,
    direct_dependents,
    transitive_dependents,
    affected_packages,
    related_tests,
    risk: riskInfo.risk,
    level: riskInfo.risk,
    computed_risk: riskInfo.risk,
    risk_signals: riskInfo.signals,
    confidence,
    verification_mode,
    trusted:
      !preImpact && confidence >= 0.75 && riskInfo.risk !== "UNKNOWN" && analysisComplete,
    analysis_quality: quality,
    graph_quality: quality,
    analysis_complete: analysisComplete,
    pre_impact: preImpact,
    phase: git.phase || (preImpact ? "pre" : "post"),
    graph_freshness: { valid: true, current_head: git.head_commit },
    uncertainties: [
      ...(unsupportedFiles > 0 ? ["unsupported_language_coverage"] : []),
      ...(parseErrors > 0 ? ["parse_errors"] : []),
      ...(index.stats.truncated ? ["source_index_truncated"] : []),
      ...(index.stats.unreadable_directories.length || index.stats.unreadable_files.length
        ? ["source_index_unreadable"] : []),
    ],
    dimensions: {
      symbols: changed_symbols.length,
      dependents: direct_dependents.length,
      tests: related_tests.length,
    },
    index_stats: index.stats,
    path_filter: {
      version: PATH_FILTER_VERSION,
      policy_digest: policy.policy_digest || null,
      ignored_patterns: policy.ignored_patterns,
      ignored_files: ignoredFiles,
    },
    placeholder_fields: [],
  };
}

function dedupeIgnored(entries) {
  const seen = new Set();
  return entries.filter((entry) => {
    const key = `${entry.path}:${entry.pattern || entry.reason}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export { collectGitEvidence };

function normalizePlannedTargets(raw) {
  if (!raw) return [];
  const list = Array.isArray(raw) ? raw : String(raw).split(/[,\s]+/);
  return [
    ...new Set(
      list
        .map((entry) =>
          typeof entry === "string"
            ? entry
            : entry?.path || entry?.file || "",
        )
        .map((p) => String(p || "").replace(/\\/g, "/").replace(/^\.\//, ""))
        .filter(Boolean),
    ),
  ];
}
