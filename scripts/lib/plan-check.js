import fs from "node:fs";
import path from "node:path";
import { buildTaskDag, detectCycle, scheduleParallel } from "./task-dag.js";
import { globsOverlap } from "./impact/boundaries.js";
import { estimateAgentCalls } from "./agent-estimate.js";
import { inferPlanningMode, normalizePlanningMode } from "./planning.js";
import { requirementMappingErrors } from "./traceability.js";
import { spawnSync } from "node:child_process";
import { readPrivateBaseline } from "./private-baseline.js";

const PLACEHOLDER_PLAN_COMMITS = new Set([
  "NO_GIT_REPO",
  "N/A",
  "NA",
  "NONE",
  "NULL",
  "TODO",
]);

const GENERIC_TITLE_WORDS = new Set([
  "add",
  "change",
  "create",
  "fix",
  "implement",
  "make",
  "update",
  "unit",
  "task",
  "the",
  "and",
  "for",
  "with",
]);

const ACTIONABLE_WARNING_CODES = new Set([
  "MERGE_CANDIDATE",
  "STRONG_MERGE_CANDIDATE",
  "TEST_ONLY_UNIT",
  "SETUP_ONLY_UNIT",
  "DUPLICATE_ALLOWED_FILE",
  "OVERSIZED_UNIT",
]);
const WARNING_DISPOSITION_DECISIONS = new Set(["MERGED", "KEEP_SEPARATE"]);

// KEEP_SEPARATE reasons are contract categories; free text explains the
// concrete boundary but cannot invent a new category.
const KEEP_SEPARATE_REASON_CODES = new Set([
  "PUBLIC_CONTRACT",
  "SECURITY_BOUNDARY",
  "MIGRATION_BOUNDARY",
  "INDEPENDENT_ROLLBACK",
  "INDEPENDENT_SHIPPING",
  "REVIEW_SIZE_LIMIT",
  "SUBSYSTEM_BOUNDARY",
]);
// These values make review boundaries explicit; free-form text cannot suppress
// the strong merge rule.
const REVIEW_BOUNDARIES = new Set([
  "none",
  "public_contract",
  "security_boundary",
  "migration_boundary",
  "independent_rollback",
  "independent_shipping",
  "review_size_limit",
  "subsystem_boundary",
]);

function clean(value) {
  return String(value ?? "").replace(/\r$/, "").trim();
}

function unquote(value) {
  return clean(value).replace(/^['"]|['"]$/g, "");
}

function scalarAfter(lines, pattern) {
  const line = lines.find((candidate) => pattern.test(candidate));
  if (!line) return null;
  return unquote(line.replace(pattern, ""));
}

function parseNumber(value) {
  const match = String(value ?? "").match(/\b(\d+)\b/);
  return match ? Number(match[1]) : null;
}

function parseEstimatedLines(value) {
  const text = clean(value);
  if (!text) return null;
  if (/^\d+$/.test(text)) return Number(text);
  return text;
}

function parseBooleanMetadata(value) {
  const text = clean(value);
  if (/^true$/i.test(text)) return true;
  if (/^false$/i.test(text)) return false;
  return text;
}

function normalizeUserOutcome(value) {
  return typeof value === "string" ? value.trim().replace(/\s+/g, " ") : value;
}

function userOutcomeKey(value) {
  if (typeof value !== "string") return "";
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function normalizeReviewBoundary(value) {
  return typeof value === "string"
    ? value.trim().toLowerCase().replace(/[\s-]+/g, "_")
    : value;
}

function firstOwnValue(object, keys) {
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(object, key)) return object[key];
  }
  return undefined;
}

function splitValues(value) {
  const text = clean(value);
  if (!text || /^none$/i.test(text)) return [];
  const values = text
    .replace(/\band\b/gi, ",")
    .split(/[,;|]/)
    .map((part) => part.replace(/^[-*]\s*/, "").trim())
    .filter((part) => part && !/^none$/i.test(part));
  return values.length > 0 ? values : [text];
}

function extractPathTokens(value) {
  const text = clean(value);
  const quoted = [...text.matchAll(/`([^`]+)`/g)].map((match) => match[1]);
  const source = quoted.length > 0 ? quoted : splitValues(text);
  return source
    .map((item) => item.replace(/^\*\s*/, "").trim())
    .map((item) => item.replace(/\s+–.*$/, "").replace(/\s+-\s+.*$/, ""))
    .filter(
      (item) =>
        item &&
        !/^<|^path\/to|^files that|^list from|^the /i.test(item) &&
        /[./\\*]/.test(item),
    )
    .map((item) => item.replace(/^[./]+(?=[A-Za-z])/, ""));
}

function normalizeWarningDispositions(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.map((item) => {
    const disposition = item && typeof item === "object" ? item : {};
    const rawUnits = disposition.units ?? disposition.unit_ids ?? disposition.unit;
    const units = Array.isArray(rawUnits)
      ? rawUnits.map(clean).filter(Boolean)
      : splitValues(rawUnits);
    return {
      ...disposition,
      code: clean(disposition.code).toUpperCase(),
      units: [...new Set(units)],
      file: clean(disposition.file),
      decision: clean(disposition.decision).toUpperCase(),
      reason_code: clean(disposition.reason_code ?? disposition.reasonCode).toUpperCase(),
      reason: clean(disposition.reason),
    };
  });
}

/** Parse the small YAML-like disposition block emitted by writing-plans. */
function parseWarningDispositions(lines) {
  const start = lines.findIndex((line) =>
    /^##\s+(?:Plan\s+Check\s+)?(?:Warning\s+)?Dispositions\s*$/i.test(line),
  );
  if (start < 0) return [];
  const end = lines.findIndex(
    (line, index) => index > start && /^##\s+/.test(line),
  );
  const section = lines.slice(start + 1, end < 0 ? lines.length : end);
  const raw = [];
  let current = null;
  for (const line of section) {
    const code = line.match(/^\s*[-*]\s*code\s*:\s*(.+)$/i);
    if (code) {
      if (current) raw.push(current);
      current = { code: unquote(code[1]) };
      continue;
    }
    if (!current) continue;
    const field = line.match(/^\s*[-*]?\s*(units?|unit_ids?|file|decision|reason_code|reason)\s*:\s*(.*)$/i);
    if (!field) continue;
    const key = field[1].toLowerCase();
    const value = unquote(field[2]);
    if (key === "unit" || key === "units" || key === "unit_ids") {
      current.units = splitValues(value);
    } else {
      current[key] = value;
    }
  }
  if (current) raw.push(current);
  return normalizeWarningDispositions(raw);
}

function headingSections(lines) {
  const matches = [];
  for (let i = 0; i < lines.length; i += 1) {
    const match = lines[i].match(
      /^###\s+(?:Execution\s+Unit|Task)\s+(?:\d+|[A-Za-z0-9._-]+)\s*:\s*(.+)$/i,
    );
    if (match) matches.push({ index: i, title: clean(match[1]) });
  }
  return matches.map((entry, index) => {
    const nextUnit = index + 1 < matches.length ? matches[index + 1].index : lines.length;
    const nextSection = lines.findIndex(
      (line, candidate) => candidate > entry.index && /^##\s+/.test(line),
    );
    const end = Math.min(nextUnit, nextSection < 0 ? lines.length : nextSection);
    return { ...entry, lines: lines.slice(entry.index + 1, end) };
  });
}

/** Body lines of one `## Heading` block, without the heading itself. */
function namedSection(lines, pattern) {
  const start = lines.findIndex((line) => pattern.test(clean(line)));
  if (start < 0) return null;
  const end = lines.findIndex(
    (line, index) => index > start && /^#{2,3}\s+/.test(clean(line)),
  );
  return lines.slice(start + 1, end < 0 ? lines.length : end).map(clean);
}

function bulletItems(sectionLines) {
  if (!Array.isArray(sectionLines)) return [];
  return sectionLines
    .map((line) => clean(line).replace(/^[-*]\s*/, "").replace(/^\[[ xX]\]\s*/, ""))
    .filter((line) => line && !/^none$/i.test(line));
}

/** Plan goal: a `Goal:` scalar or the prose under `## Goal`. */
function parseGoal(lines) {
  const scalar = scalarAfter(lines, /^\s*(?:[-*]\s*)?Goal\s*:\s*/i);
  if (scalar) return scalar;
  const section = namedSection(lines, /^##\s+Goal\s*$/i);
  if (!section) return null;
  const prose = section.filter(Boolean).join(" ").trim();
  return prose || null;
}

/** Explicit out-of-scope declarations: `## Non-goals` bullets or a scalar list. */
function parseNonGoals(lines) {
  const section = namedSection(lines, /^##\s+Non[-_ ]?goals?\s*$/i);
  const items = bulletItems(section);
  if (items.length > 0) return items;
  const scalar = scalarAfter(lines, /^\s*(?:[-*]\s*)?Non[-_ ]?goals?\s*:\s*/i);
  return scalar ? splitValues(scalar) : [];
}

/**
 * PR8: the plan's optional `## Requirements` section. Each bullet declares one
 * requirement with a stable id the units then claim with `covers:`:
 *
 *   - R1: a caller can clamp a sum
 *   - R2 — a caller can clamp an average
 *
 * The section is optional; a plan that omits it is unchanged. When it is
 * present, the PLANNED gate requires every requirement to be mapped to a unit,
 * so a plan cannot silently drop part of the user's ask.
 */
function parseRequirements(lines) {
  const section = namedSection(lines, /^##\s+Requirements?\s*$/i);
  const items = bulletItems(section);
  const requirements = [];
  const seen = new Set();
  items.forEach((item, index) => {
    const text = clean(item);
    if (!text) return;
    const match = text.match(/^([A-Za-z][A-Za-z0-9._-]{0,31})\s*(?::|[—–-]\s)\s*(.+)$/);
    const id = match ? match[1] : `R${index + 1}`;
    const body = match ? clean(match[2]) : text;
    if (seen.has(id.toLowerCase())) return;
    seen.add(id.toLowerCase());
    requirements.push({ id, text: body });
  });
  return requirements;
}

/**
 * Commit the plan was written against. Accepts the explicit metadata field and
 * the nexus-writing-plans generation banner, which both record the same fact.
 */
function parsePlanCommit(lines) {
  const explicit = scalarAfter(
    lines,
    /^\s*(?:[-*>]\s*)?(?:plan[_ ]commit|base[_ ]commit|plan\/base\s+commit)\s*:\s*/i,
  );
  if (explicit) return explicit.split(/\s+/)[0].replace(/[(),]/g, "") || null;
  const banner = lines.find((line) => /against\s+commit\s+/i.test(clean(line)));
  if (!banner) return null;
  const match = clean(banner).match(/against\s+commit\s+`?([0-9a-f]{7,40})`?/i);
  return match ? match[1] : null;
}

function parseJustification(lines) {
  const start = lines.findIndex((line) =>
    /^##\s+Execution\s+Unit\s+Justification\s*$/i.test(line),
  );
  if (start < 0) return null;
  const end = lines.findIndex(
    (line, index) => index > start && /^##\s+/.test(line),
  );
  const section = lines.slice(start + 1, end < 0 ? lines.length : end);
  const number = scalarAfter(section, /^\s*(?:[-*]\s*)?Number\s+of\s+units\s*:\s*/i);
  const fewer = section
    .map(clean)
    .findIndex((line) => /^Why\s+not\s+fewer\s*:/i.test(line));
  const more = section
    .map(clean)
    .findIndex((line) => /^Why\s+not\s+more\s*:/i.test(line));
  const hasReason = (index) => {
    if (index < 0) return false;
    const nextHeading = section.findIndex(
      (line, candidate) => candidate > index && /^Why\s+not\s+/i.test(clean(line)),
    );
    const body = section
      .slice(index + 1, nextHeading < 0 ? section.length : nextHeading)
      .map(clean)
      .filter((line) => line && !/^[-*]\s*N\/?A\.?$/i.test(line));
    return body.length > 0;
  };
  return {
    number_of_units: parseNumber(number),
    why_not_fewer: hasReason(fewer),
    why_not_more: hasReason(more),
    raw: section,
  };
}

function parseUnit(section, index) {
  const lines = section.lines.map(clean);
  const metadata = {
    id: scalarAfter(lines, /^[-*]\s*id\s*:\s*/i),
    depends_on: splitValues(
      scalarAfter(lines, /^[-*]\s*(?:depends\s+on|depends_on|deps)\s*:\s*/i),
    ),
    effort: scalarAfter(lines, /^[-*]\s*effort\s*:\s*/i),
    confidence: scalarAfter(lines, /^[-*]\s*confidence\s*:\s*/i),
    risk: scalarAfter(lines, /^[-*]\s*risk\s+if\s+wrong\s*:\s*/i),
    user_outcome: scalarAfter(lines, /^[-*]\s*user[_ ]+outcome\s*:\s*/i),
    independently_shippable: parseBooleanMetadata(
      scalarAfter(lines, /^[-*]\s*independently[_ ]+shippable\s*:\s*/i),
    ),
    review_boundary: scalarAfter(lines, /^[-*]\s*review[_ ]+boundary\s*:\s*/i),
    covers: splitValues(
      scalarAfter(lines, /^[-*]\s*covers\s*:\s*/i),
    ),
  };

  const allowedFiles = [];
  let inScope = false;
  let inAcceptance = false;
  let inVerification = false;
  let inEvidence = false;
  let inStop = false;
  const acceptance = [];
  const verification = [];
  const evidence = [];
  const stopConditions = [];
  for (const line of lines) {
    if (
      /^[-*]\s*(?:id|depends(?:\s+on)?|deps|effort|confidence|risk\s+if\s+wrong|user[_ ]+outcome|independently[_ ]+shippable|review[_ ]+boundary|covers|estimated[_ ]+lines?|lines?)\s*:/i.test(line)
    ) {
      inScope = false;
      inAcceptance = false;
      inVerification = false;
      inEvidence = false;
      inStop = false;
    }
    // STOP conditions and Evidence own the bullets that follow their marker, so
    // they are matched before the generic section resets below.
    const stopMarker = line.match(/^[-*]\s*stop\s+conditions?\b[^:]*:\s*(.*)$/i);
    if (stopMarker) {
      inStop = true;
      inEvidence = false;
      inScope = false;
      inAcceptance = false;
      inVerification = false;
      const inline = clean(stopMarker[1]);
      if (inline) stopConditions.push(inline);
      continue;
    }
    const evidenceMarker = line.match(/^[-*]\s*evidence\s*:\s*(.*)$/i);
    if (evidenceMarker) {
      inEvidence = true;
      inStop = false;
      inScope = false;
      inAcceptance = false;
      inVerification = false;
      const inline = clean(evidenceMarker[1]);
      if (inline) evidence.push(inline);
      continue;
    }
    if (/^[-*]\s*scope\s*:/i.test(line)) {
      inScope = true;
      inAcceptance = false;
      inVerification = false;
      inEvidence = false;
      inStop = false;
      continue;
    }
    if (/^[-*]\s*acceptance\s+criteria\s*:/i.test(line)) {
      inAcceptance = true;
      inScope = false;
      inVerification = false;
      inEvidence = false;
      inStop = false;
      continue;
    }
    if (/^[-*]\s*verification(?:\s+gates?|\s+steps?)?(?:\s*\([^)]*\))?\s*:/i.test(line)) {
      inVerification = true;
      inAcceptance = false;
      inScope = false;
      inEvidence = false;
      inStop = false;
      continue;
    }
    if (/^[-*]\s*(?:out|related\s+callers?|implementation\s+sketch)\b/i.test(line)) {
      inAcceptance = false;
      inVerification = false;
      inScope = false;
      inEvidence = false;
      inStop = false;
      continue;
    }
    if (/^[-*]\s*context\s*:/i.test(line)) {
      inAcceptance = false;
      inVerification = false;
      inScope = false;
      inEvidence = false;
      inStop = false;
      continue;
    }
    if (/^(?:[-*]\s*)?(?:scope|acceptance|verification|evidence)\b/i.test(line)) {
      // Avoid carrying a section marker across a new metadata field.
      if (!/^[-*]\s{2,}/.test(line)) {
        inAcceptance = false;
        inVerification = false;
      }
    }

    const inMatch = line.match(/^[-*]\s*in\s*:\s*(.+)$/i);
    const filesMatch = line.match(/^[-*]\s*(?:allowed[_ ]files|files)\s*:\s*(.+)$/i);
    if (inMatch) allowedFiles.push(...extractPathTokens(inMatch[1]));
    if (filesMatch) allowedFiles.push(...extractPathTokens(filesMatch[1]));
    if (inScope && !inMatch && !filesMatch) {
      allowedFiles.push(...extractPathTokens(line.replace(/^[-*]\s*/, "")));
    }

    const checkbox = line.match(/^[-*]\s+\[[ xX]\]\s+(.+)$/);
    if (checkbox && inAcceptance) acceptance.push(clean(checkbox[1]));
    if (inVerification) {
      const gate = line.match(/^(?:\d+[.)]|[-*])\s+(.+)$/);
      if (gate && clean(gate[1])) verification.push(clean(gate[1]));
      else if (line) verification.push(line);
    }
    if (inEvidence && line) {
      evidence.push(clean(line).replace(/^[-*]\s*/, ""));
    }
    if (inStop && line) {
      stopConditions.push(clean(line).replace(/^[-*]\s*/, ""));
    } else if (!inStop && /^[-*]\s*STOP\s+(?:if|when)\b/i.test(line)) {
      // A bare `- STOP if ...` bullet is a stop condition even without a marker.
      stopConditions.push(clean(line).replace(/^[-*]\s*/, ""));
    }
  }

  // Some plans use checkbox criteria without a separate marker. Accept those
  // only when they are in the unit section and do not look like a sketch.
  if (acceptance.length === 0) {
    for (const line of lines) {
      const checkbox = line.match(/^[-*]\s+\[[ xX]\]\s+(.+)$/);
      if (checkbox && !/verification|stop condition|rollback/i.test(line)) {
        acceptance.push(clean(checkbox[1]));
      }
    }
  }

  const estimatedLineText = scalarAfter(
    lines,
    /^[-*]\s*(?:estimated[_ ]+)?lines?\s*:\s*/i,
  );
  const title = section.title;
  return {
    id: metadata.id || `unit-${index + 1}`,
    title,
    description: lines
      .filter(
        (line) =>
          line &&
          !/^[-*]\s*(?:id|depends|deps|effort|confidence|risk|scope|acceptance|verification|evidence|allowed|files|stop|user[_ ]+outcome|independently[_ ]+shippable|review[_ ]+boundary|covers|estimated[_ ]+lines?|lines?)\b/i.test(line),
      )
      .join(" "),
    depends_on: metadata.depends_on,
    allowed_files: [...new Set(allowedFiles)],
    acceptance_criteria: [...new Set(acceptance)],
    verification_gates: [...new Set(verification)],
    evidence: [...new Set(evidence)],
    stop_conditions: [...new Set(stopConditions)],
    effort: metadata.effort,
    confidence: metadata.confidence,
    risk: metadata.risk,
    user_outcome: normalizeUserOutcome(metadata.user_outcome),
    independently_shippable: metadata.independently_shippable,
    review_boundary: normalizeReviewBoundary(metadata.review_boundary),
    estimated_lines: parseEstimatedLines(estimatedLineText),
    covers: metadata.covers,
    source_heading: section.title,
  };
}

/** Parse the supported PLAN.md execution-unit formats without executing code. */
export function parsePlanMarkdown(planText) {
  const text = String(planText ?? "");
  const lines = text.replace(/\r/g, "").split("\n");
  const units = headingSections(lines).map(parseUnit);
  const planningMode = scalarAfter(
    lines,
    /^\s*(?:[-*]\s*)?Planning\s+mode\s*:\s*/i,
  );
  return {
    source: "markdown",
    text,
    planning_mode: planningMode ? normalizePlanningMode(planningMode) : null,
    goal: parseGoal(lines),
    non_goals: parseNonGoals(lines),
    requirements: parseRequirements(lines),
    plan_commit: parsePlanCommit(lines),
    execution_units: units,
    tasks: units,
    justification: parseJustification(lines),
    warning_dispositions: parseWarningDispositions(lines),
  };
}

function normalizeUnit(raw, index) {
  const unit = raw && typeof raw === "object" ? raw : {};
  const acceptance = unit.acceptance_criteria ?? unit.acceptance ?? unit.criteria;
  const verification = unit.verification_gates ?? unit.verification ?? unit.tests;
  const files = unit.allowed_files ?? unit.files ?? unit.scope?.in;
  const evidence = unit.evidence ?? unit.context;
  const stop = unit.stop_conditions ?? unit.stopConditions ?? unit.stop;
  return {
    ...unit,
    id: clean(unit.id || unit.unit_id || unit.task_id || `unit-${index + 1}`),
    title: clean(unit.title || unit.name || unit.id || `Execution Unit ${index + 1}`),
    depends_on: splitValues(unit.depends_on ?? unit.deps ?? unit.dependencies),
    allowed_files: Array.isArray(files)
      ? files.map(clean).filter(Boolean)
      : extractPathTokens(files || ""),
    evidence: Array.isArray(evidence)
      ? evidence
          .map((item) =>
            clean(typeof item === "object" ? item.text || item.file || "" : item),
          )
          .filter(Boolean)
      : splitValues(evidence),
    stop_conditions: Array.isArray(stop)
      ? stop
          .map((item) =>
            clean(typeof item === "object" ? item.text || item.condition || "" : item),
          )
          .filter(Boolean)
      : splitValues(stop),
    acceptance_criteria: Array.isArray(acceptance)
      ? acceptance.map((item) => clean(typeof item === "object" ? item.criterion || item.text : item)).filter(Boolean)
      : splitValues(acceptance),
    verification_gates: Array.isArray(verification)
      ? verification.map((item) => clean(typeof item === "object" ? item.command || item.cmd || item.text : item)).filter(Boolean)
      : splitValues(verification),
    user_outcome: normalizeUserOutcome(
      firstOwnValue(unit, ["user_outcome", "userOutcome"]),
    ),
    independently_shippable: firstOwnValue(unit, [
      "independently_shippable",
      "independentlyShippable",
    ]),
    review_boundary: normalizeReviewBoundary(
      firstOwnValue(unit, ["review_boundary", "reviewBoundary"]),
    ),
    estimated_lines: firstOwnValue(unit, [
      "estimated_lines",
      "estimatedLines",
      "lines",
    ]),
  };
}

export function normalizePlan(plan) {
  if (typeof plan === "string") return parsePlanMarkdown(plan);
  const raw = plan && typeof plan === "object" ? plan : {};
  const candidates = raw.execution_units ?? raw.units ?? raw.tasks;
  const units = Array.isArray(candidates)
    ? candidates.map(normalizeUnit)
    : [];
  return {
    ...raw,
    source: raw.source || "json",
    planning_mode: raw.planning_mode || raw.planningMode || null,
    goal: typeof raw.goal === "string" && raw.goal.trim() ? raw.goal.trim() : null,
    non_goals: Array.isArray(raw.non_goals ?? raw.nonGoals)
      ? (raw.non_goals ?? raw.nonGoals).map(clean).filter(Boolean)
      : splitValues(raw.non_goals ?? raw.nonGoals),
    plan_commit:
      clean(raw.plan_commit ?? raw.planCommit ?? raw.base_commit ?? raw.baseCommit) ||
      null,
    execution_units: units,
    tasks: units,
    justification: raw.justification || raw.execution_unit_justification || null,
    warning_dispositions: normalizeWarningDispositions(
      raw.warning_dispositions ?? raw.warningDispositions,
    ),
  };
}

function titleTokens(unit) {
  return new Set(
    `${unit.title || ""}`
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((token) => token.length > 2 && !GENERIC_TITLE_WORDS.has(token)),
  );
}

function sameFeatureOutcome(a, b) {
  const left = titleTokens(a);
  const right = titleTokens(b);
  if (left.size === 0 || right.size === 0) return false;
  const intersection = [...left].filter((token) => right.has(token)).length;
  return intersection >= 2 && intersection / Math.min(left.size, right.size) >= 0.5;
}

function isTestOnly(unit) {
  const files = unit.allowed_files || [];
  if (files.length === 0) return /\btests?\b/i.test(unit.title || "") && !/\b(?:api|service|model|endpoint|source)\b/i.test(unit.title || "");
  return files.every((file) => /(^|\/)(?:test|tests|spec|__tests__)(\/|$)|\.(?:test|spec)\.[^.]+$/i.test(file));
}

function isSetupOnly(unit) {
  const text = `${unit.title || ""} ${unit.description || ""}`;
  const files = unit.allowed_files || [];
  return (
    /\b(?:setup|scaffold|bootstrap|wiring|plumbing|configuration|config)\b/i.test(text) &&
    (files.length === 0 || files.every((file) => /(?:config|setup|fixture|scaffold|bootstrap|\.env)/i.test(file)))
  );
}

function unitOverlap(a, b) {
  const left = a.allowed_files || [];
  const right = b.allowed_files || [];
  const pairs = [];
  for (const one of left) {
    for (const two of right) {
      if (globsOverlap(one, two)) pairs.push([one, two]);
    }
  }
  const union = new Set([...left, ...right]).size;
  return { pairs, ratio: union ? pairs.length / union : 0 };
}

function describeCandidate(a, b, overlap) {
  const reasons = [];
  if (overlap.pairs.length > 0) reasons.push("overlapping allowed_files");
  if (sameFeatureOutcome(a, b)) reasons.push("same feature outcome language");
  if (isTestOnly(a) && a.depends_on?.includes(b.id)) reasons.push("tests are only for the dependent unit");
  if (isTestOnly(b) && b.depends_on?.includes(a.id)) reasons.push("tests are only for the dependent unit");
  return reasons;
}

function hasDirectDependency(a, b) {
  return (a.depends_on || []).includes(b.id) || (b.depends_on || []).includes(a.id);
}

function isStrongMergeCandidate(a, b, { maxFiles, maxLines }) {
  if (!hasDirectDependency(a, b)) return false;
  if (a.independently_shippable !== false || b.independently_shippable !== false) {
    return false;
  }
  if (a.review_boundary !== "none" || b.review_boundary !== "none") return false;
  const outcome = userOutcomeKey(a.user_outcome);
  if (!outcome || outcome !== userOutcomeKey(b.user_outcome)) return false;
  if (
    !Number.isInteger(a.estimated_lines) ||
    a.estimated_lines <= 0 ||
    !Number.isInteger(b.estimated_lines) ||
    b.estimated_lines <= 0
  ) {
    return false;
  }
  const files = new Set([...(a.allowed_files || []), ...(b.allowed_files || [])]);
  return files.size <= maxFiles && a.estimated_lines + b.estimated_lines <= maxLines;
}

function warningUnits(warning) {
  if (Array.isArray(warning.units)) return warning.units.map(clean).filter(Boolean);
  if (warning.unit) return [clean(warning.unit)];
  return [];
}

function dispositionMatchesWarning(disposition, warning) {
  if (disposition.code !== warning.code) return false;
  if (warning.file && disposition.file !== warning.file) return false;
  const expectedUnits = warningUnits(warning);
  const actualUnits = Array.isArray(disposition.units)
    ? disposition.units
    : [];
  if (expectedUnits.length === 0) return actualUnits.length === 0;
  if (expectedUnits.length !== actualUnits.length) return false;
  return expectedUnits.every((unit) => actualUnits.includes(unit));
}

function validateWarningDispositions(warnings, dispositions) {
  const errors = [];
  const actionable = warnings.filter((warning) =>
    ACTIONABLE_WARNING_CODES.has(warning.code),
  );
  for (const warning of actionable) {
    if (!dispositions.some((item) => dispositionMatchesWarning(item, warning))) {
      const target = warningUnits(warning).join(", ") || warning.file || "plan";
      errors.push({
        code: "MISSING_WARNING_DISPOSITION",
        warning_code: warning.code,
        units: warning.units || (warning.unit ? [warning.unit] : undefined),
        file: warning.file,
        message: `${warning.code} for ${target} requires a MERGED or KEEP_SEPARATE disposition with a reason`,
      });
    }
  }
  for (const disposition of dispositions) {
    if (!ACTIONABLE_WARNING_CODES.has(disposition.code)) {
      errors.push({
        code: "UNKNOWN_WARNING_DISPOSITION",
        message: `warning disposition has unsupported code ${disposition.code || "(missing)"}`,
      });
      continue;
    }
    if (!WARNING_DISPOSITION_DECISIONS.has(disposition.decision)) {
      errors.push({
        code: "INVALID_WARNING_DISPOSITION",
        warning_code: disposition.code,
        message: `${disposition.code} disposition must use decision MERGED or KEEP_SEPARATE`,
      });
    }
    if (!disposition.reason) {
      errors.push({
        code: "INVALID_WARNING_DISPOSITION",
        warning_code: disposition.code,
        message: `${disposition.code} disposition requires a reason`,
      });
    }
    if (disposition.decision === "KEEP_SEPARATE") {
      if (!KEEP_SEPARATE_REASON_CODES.has(disposition.reason_code)) {
        errors.push({
          code: "INVALID_WARNING_REASON_CODE",
          warning_code: disposition.code,
          message: `${disposition.code} KEEP_SEPARATE disposition requires a supported reason_code`,
        });
      }
      const strongWarning = actionable.find(
        (warning) =>
          warning.code === "STRONG_MERGE_CANDIDATE" &&
          dispositionMatchesWarning(disposition, warning),
      );
      if (strongWarning) {
        errors.push({
          code: "STRONG_MERGE_CANDIDATE_CANNOT_KEEP_SEPARATE",
          warning_code: strongWarning.code,
          units: warningUnits(strongWarning),
          message: `STRONG_MERGE_CANDIDATE for ${warningUnits(strongWarning).join(", ")} cannot be kept separate while its merge prerequisites hold`,
        });
      }
    }
    if (
      disposition.decision === "MERGED" &&
      actionable.some((warning) => dispositionMatchesWarning(disposition, warning))
    ) {
      errors.push({
        code: "MERGED_DISPOSITION_REQUIRES_PLAN_CHANGE",
        warning_code: disposition.code,
        units: disposition.units,
        file: disposition.file,
        message: `${disposition.code} is still present in the plan; merge or resolve it, rerun plan-check, and remove this disposition`,
      });
    }
    if (!actionable.some((warning) => dispositionMatchesWarning(disposition, warning))) {
      errors.push({
        code: "UNKNOWN_WARNING_DISPOSITION",
        warning_code: disposition.code,
        message: `${disposition.code} disposition does not match an actionable warning`,
      });
    }
  }
  return errors;
}

/**
 * Return a maximum-cardinality set of disjoint candidate pairs for the
 * decomposition suggestion. This intentionally suggests pair merges only;
 * overlapping candidates are not subtracted once per edge.
 */
function maximumMergeMatchingSize(units, candidates) {
  const index = new Map(units.map((unit, position) => [unit.id, position]));
  const edges = candidates
    .map((candidate) => (candidate.units || []).map((id) => index.get(id)))
    .filter(([left, right]) => Number.isInteger(left) && Number.isInteger(right) && left !== right)
    .map(([left, right]) => [Math.min(left, right), Math.max(left, right)])
    .sort(([a, b], [c, d]) => a - c || b - d);
  if (edges.length === 0) return 0;

  // Exact memoized matching is practical for the small plans this linter is
  // designed to advise on. Fall back to a deterministic maximal matching for
  // unusually large plans rather than allowing the suggestion to dominate a
  // lint run.
  if (units.length > 18) {
    const used = new Set();
    let matched = 0;
    for (const [left, right] of edges) {
      if (used.has(left) || used.has(right)) continue;
      used.add(left);
      used.add(right);
      matched += 1;
    }
    return matched;
  }

  const adjacency = Array.from({ length: units.length }, () => []);
  for (const [left, right] of edges) {
    adjacency[left].push(right);
    adjacency[right].push(left);
  }
  const memo = new Map();
  function solve(mask) {
    if (mask === 0) return 0;
    if (memo.has(mask)) return memo.get(mask);
    const firstBit = mask & -mask;
    const first = Math.log2(firstBit);
    let best = solve(mask ^ firstBit);
    for (const neighbor of adjacency[first]) {
      const neighborBit = 1 << neighbor;
      if ((mask & neighborBit) === 0) continue;
      best = Math.max(best, 1 + solve(mask ^ firstBit ^ neighborBit));
    }
    memo.set(mask, best);
    return best;
  }
  return solve((1 << units.length) - 1);
}

/**
 * Mode-aware PLAN document contract (PR5.A).
 *
 * Every mode requires the same *safety* content: goal, explicit non-goals, the
 * commit the plan was written against, and per-unit evidence, scope, acceptance
 * criteria, verification gates, and STOP conditions. Modes differ only in the
 * narrative sections a plan must carry:
 *
 * - `compact` (one execution unit): no decomposition essay, no findings triage,
 *   no diagram, no global verification/rollback/outcome-memory prose.
 * - `standard` / `deep`, and any multi-unit plan: the decomposition
 *   justification stays mandatory because there is a decomposition to defend.
 *
 * A compact *document* never authorizes compact *planning*: PR4's re-derived
 * admissibility is still the authority for that decision.
 */
export const PLAN_CONTRACT_VERSION = "nexus-plan-contract/1";

const ALWAYS_REQUIRED_SECTIONS = Object.freeze([
  "planning_mode",
  "plan_commit",
  "goal",
  "non_goals",
  "execution_units",
  "unit_metadata",
  "evidence",
  "allowed_files",
  "acceptance_criteria",
  "verification_gates",
  "stop_conditions",
]);

const COMPACT_RELAXED_SECTIONS = Object.freeze([
  "execution_unit_justification",
  "findings_triage",
  "context_and_evidence_prose",
  "dependency_diagram",
  "global_verification_strategy",
  "rollback_section",
  "outcome_memory_section",
  "implementation_sketch",
]);

export function planContract(planningMode, unitCount = 1) {
  const mode = normalizePlanningMode(planningMode, "standard");
  const compactDocument = mode === "compact" && Number(unitCount) === 1;
  return {
    version: PLAN_CONTRACT_VERSION,
    planning_mode: mode,
    compact_document: compactDocument,
    required_sections: compactDocument
      ? [...ALWAYS_REQUIRED_SECTIONS]
      : [...ALWAYS_REQUIRED_SECTIONS, "execution_unit_justification"],
    relaxed_sections: compactDocument ? [...COMPACT_RELAXED_SECTIONS] : [],
  };
}

/**
 * Run the deterministic pre-finalization linter. Decomposition warnings are
 * advisory only after every actionable warning has an explicit disposition;
 * use `requireWarningDispositions: false` for diagnostic-only callers.
 */
function commitExists(root, commit) {
  if (!root || !commit || String(commit).startsWith("content-hash:")) return true;
  const result = spawnSync("git", ["cat-file", "-t", commit], {
    cwd: root,
    encoding: "utf8",
  });
  return result.status === 0 && String(result.stdout || "").trim() === "commit";
}

function privateBaselineForPlan(options = {}) {
  const runId = options.runId || options.run_id || null;
  if (!runId) return null;
  const candidates = [];
  if (typeof options.worktree === "string" && options.worktree.trim()) {
    candidates.push(path.resolve(options.worktree));
  }
  if (typeof options.planPath === "string" && options.planPath.trim()) {
    candidates.push(path.resolve(path.dirname(options.planPath), "..", ".."));
  }
  for (const root of candidates) {
    const marker = readPrivateBaseline(root, runId);
    if (!marker?.commit || marker.run_id !== runId) continue;
    if (!commitExists(root, marker.commit)) continue;
    return marker;
  }
  return null;
}

export function checkPlan(plan, options = {}) {
  const normalized = normalizePlan(plan);
  const units = normalized.execution_units;
  const errors = [];
  const warnings = [];
  const mergeCandidates = [];
  const duplicateFiles = new Map();
  const maxFiles = Number(options.maxFiles) > 0 ? Number(options.maxFiles) : 12;
  const maxLines = Number(options.maxLines) > 0 ? Number(options.maxLines) : 400;
  const declaredMode = normalizePlanningMode(
    normalized.planning_mode ||
      options.planningMode ||
      inferPlanningMode({ unit_count: units.length }),
    "standard",
  );
  const contract = planContract(declaredMode, units.length);
  // A compact plan with more than one unit is not a compact document: the
  // decomposition still has to be defended, so the standard contract applies.
  if (declaredMode === "compact" && units.length > 1) {
    warnings.push({
      code: "COMPACT_PLAN_MULTIPLE_UNITS",
      units: units.map((unit) => unit.id),
      message: `plan declares compact planning with ${units.length} execution units; the standard PLAN contract applies`,
    });
  }
  if (!normalized.goal) {
    errors.push({
      code: "MISSING_PLAN_GOAL",
      message: "plan must state a Goal",
    });
  }
  if (!Array.isArray(normalized.non_goals) || normalized.non_goals.length === 0) {
    errors.push({
      code: "MISSING_PLAN_NON_GOALS",
      message: "plan must state at least one explicit non-goal",
    });
  }
  const planCommit = String(normalized.plan_commit || "").trim();
  const placeholderCommit =
    !planCommit || PLACEHOLDER_PLAN_COMMITS.has(planCommit.toUpperCase());
  if (placeholderCommit) {
    const marker = privateBaselineForPlan(options);
    if (marker?.commit) {
      normalized.plan_commit = marker.commit;
      warnings.push({
        code: "PRIVATE_BASELINE_COMMIT",
        message: `Plan commit was ${planCommit || "missing"}; using the private baseline ${marker.commit}.`,
      });
    } else {
      errors.push({
        code: "MISSING_PLAN_COMMIT",
        message: "plan must record the plan/base commit it was written against",
      });
    }
  }

  if (units.length === 0) {
    errors.push({ code: "NO_EXECUTION_UNITS", message: "plan must define at least one Execution Unit" });
  }

  const ids = new Map();
  for (const unit of units) {
    if (ids.has(unit.id)) {
      errors.push({ code: "DUPLICATE_UNIT_ID", unit: unit.id, message: `duplicate execution unit id ${unit.id}` });
    }
    ids.set(unit.id, unit);
    for (const file of unit.allowed_files || []) {
      if (!duplicateFiles.has(file)) duplicateFiles.set(file, []);
      duplicateFiles.get(file).push(unit.id);
    }
    if ((unit.allowed_files || []).length === 0) {
      errors.push({
        code: "MISSING_ALLOWED_FILES",
        unit: unit.id,
        message: `${unit.id} has no allowed files`,
      });
    }
    if ((unit.evidence || []).length === 0) {
      errors.push({
        code: "MISSING_UNIT_EVIDENCE",
        unit: unit.id,
        message: `${unit.id} has no file evidence`,
      });
    }
    if ((unit.stop_conditions || []).length === 0) {
      errors.push({
        code: "MISSING_STOP_CONDITIONS",
        unit: unit.id,
        message: `${unit.id} has no STOP conditions`,
      });
    }
    if ((unit.acceptance_criteria || []).length === 0) {
      errors.push({ code: "MISSING_ACCEPTANCE", unit: unit.id, message: `${unit.id} has no acceptance criteria` });
    }
    if ((unit.verification_gates || []).length === 0) {
      errors.push({ code: "MISSING_VERIFICATION", unit: unit.id, message: `${unit.id} has no verification gate` });
    }
    const requiredMetadata = [
      ["user_outcome", typeof unit.user_outcome === "string" && userOutcomeKey(unit.user_outcome).length > 0],
      ["independently_shippable", typeof unit.independently_shippable === "boolean"],
      ["review_boundary", typeof unit.review_boundary === "string" && REVIEW_BOUNDARIES.has(unit.review_boundary)],
      ["estimated_lines", Number.isInteger(unit.estimated_lines) && unit.estimated_lines > 0],
    ];
    for (const [field, valid] of requiredMetadata) {
      if (!valid) {
        const missing = unit[field] == null || unit[field] === "";
        errors.push({
          code: missing ? "MISSING_UNIT_METADATA" : "INVALID_UNIT_METADATA",
          unit: unit.id,
          field,
          message: `${unit.id} needs ${field} metadata ${missing ? "with a value" : "in the supported format"}`,
        });
      }
    }
    if ((unit.allowed_files || []).length > maxFiles) {
      warnings.push({ code: "OVERSIZED_UNIT", unit: unit.id, message: `${unit.id} names ${unit.allowed_files.length} allowed files; reviewer auditability is at risk` });
    }
    if (Number(unit.estimated_lines) > maxLines || /^XL\b/i.test(unit.effort || "")) {
      warnings.push({ code: "OVERSIZED_UNIT", unit: unit.id, message: `${unit.id} is larger than the default reviewer-audit threshold` });
    }
    if (isTestOnly(unit)) {
      warnings.push({ code: "TEST_ONLY_UNIT", unit: unit.id, message: `${unit.id} appears to add tests without production behavior; merge it with the behavior it verifies` });
    }
    if (isSetupOnly(unit)) {
      warnings.push({ code: "SETUP_ONLY_UNIT", unit: unit.id, message: `${unit.id} appears to be setup-only; merge it unless the boundary is independently shippable` });
    }
    for (const dep of unit.depends_on || []) {
      if (!ids.has(dep) && !units.some((candidate) => candidate.id === dep)) {
        errors.push({ code: "UNKNOWN_DEPENDENCY", unit: unit.id, dependency: dep, message: `${unit.id} depends on unknown execution unit ${dep}` });
      }
    }
  }

  for (const [file, owners] of duplicateFiles) {
    if (owners.length > 1) {
      warnings.push({ code: "DUPLICATE_ALLOWED_FILE", file, units: owners, message: `${file} is allowed in multiple units: ${owners.join(", ")}` });
    }
  }

  let dag = null;
  if (units.length > 0 && errors.every((error) => error.code !== "DUPLICATE_UNIT_ID" && error.code !== "UNKNOWN_DEPENDENCY")) {
    try {
      dag = buildTaskDag(units);
      const cycle = detectCycle(dag);
      if (cycle) errors.push({ code: "DEPENDENCY_CYCLE", message: `dependency cycle: ${cycle.join(" → ")}`, cycle });
    } catch (error) {
      errors.push({ code: "INVALID_DAG", message: error.message });
    }
  }

  for (let i = 0; i < units.length; i += 1) {
    for (let j = i + 1; j < units.length; j += 1) {
      const overlap = unitOverlap(units[i], units[j]);
      const reasons = describeCandidate(units[i], units[j], overlap);
      const strong = isStrongMergeCandidate(units[i], units[j], {
        maxFiles,
        maxLines,
      });
      if (strong || reasons.length > 0) {
        const candidateReasons = strong
          ? [...reasons, "direct dependency shares a non-independent user outcome within review thresholds"]
          : reasons;
        const candidate = {
          code: strong ? "STRONG_MERGE_CANDIDATE" : "MERGE_CANDIDATE",
          units: [units[i].id, units[j].id],
          overlap_ratio: Number(overlap.ratio.toFixed(3)),
          reasons: candidateReasons,
          message: `${units[i].id} and ${units[j].id} are merge candidates: ${candidateReasons.join(", ")}`,
        };
        mergeCandidates.push(candidate);
        warnings.push({ ...candidate });
        if (strong) {
          errors.push({
            code: "STRONG_MERGE_REQUIRED",
            warning_code: candidate.code,
            units: candidate.units,
            message: `merge ${candidate.units.join(" and ")} into one execution unit and rerun plan-check`,
          });
        }
      }
    }
  }

  const warningDispositions = normalizeWarningDispositions(
    normalized.warning_dispositions,
  );
  const dispositionErrors = validateWarningDispositions(
    warnings,
    warningDispositions,
  );
  const requireWarningDispositions = options.requireWarningDispositions !== false;
  errors.push(
    ...dispositionErrors.filter(
      (error) =>
        requireWarningDispositions || error.code !== "MISSING_WARNING_DISPOSITION",
    ),
  );

  const justification = normalized.justification;
  const justificationRequired = contract.required_sections.includes(
    "execution_unit_justification",
  );
  if (!justification) {
    if (justificationRequired) {
      errors.push({ code: "MISSING_UNIT_JUSTIFICATION", message: "plan must include ## Execution Unit Justification" });
    }
  } else {
    if (justification.number_of_units != null && justification.number_of_units !== units.length) {
      errors.push({ code: "UNIT_COUNT_MISMATCH", message: `justification says ${justification.number_of_units} units but plan defines ${units.length}` });
    }
    if (!justification.why_not_fewer) {
      errors.push({
        code: "MISSING_FEWER_JUSTIFICATION",
        message:
          'Execution Unit Justification needs a "- Why not fewer: <reason>" bullet under "## Execution Unit Justification"',
      });
    }
    if (!justification.why_not_more) {
      errors.push({
        code: "MISSING_MORE_JUSTIFICATION",
        message:
          'Execution Unit Justification needs a "- Why not more: <reason>" bullet under "## Execution Unit Justification"',
      });
    }
  }

  const planningMode = declaredMode;
  const estimate = estimateAgentCalls({
    units: units.length || 1,
    planningMode,
    fixLoops: options.fixLoops,
    singleUnitFinalReviewReuse: options.singleUnitFinalReviewReuse,
  });
  const schedule = dag
    ? scheduleParallel(dag, {
        maxConcurrency: Math.max(1, Number(options.maxConcurrency) || 1),
      })
    : { ok: false };
  // PR8: a declared requirement must be claimed by at least one unit.
  const requirements = Array.isArray(normalized.requirements)
    ? normalized.requirements
    : [];
  for (const message of requirementMappingErrors({
    requirements,
    execution_units: units,
  })) {
    errors.push({ code: "REQUIREMENT_NOT_COVERED", message });
  }

  const mergeMatchingSize = maximumMergeMatchingSize(units, mergeCandidates);
  const suggestedUnitCount = Math.max(1, units.length - mergeMatchingSize);
  const strictFailure = options.strict === true && warnings.length > 0;
  return {
    ok: errors.length === 0 && !strictFailure,
    plan_check: errors.length === 0 ? (warnings.length > 0 ? "WARN" : "PASS") : "FAIL",
    source: normalized.source,
    unit_count: units.length,
    execution_units: units,
    tasks: units,
    planning_mode: planningMode,
    contract,
    goal: normalized.goal || null,
    non_goals: Array.isArray(normalized.non_goals) ? normalized.non_goals : [],
    requirements,
    plan_commit: normalized.plan_commit || null,
    plan_bytes:
      typeof normalized.text === "string"
        ? Buffer.byteLength(normalized.text, "utf8")
        : null,
    errors,
    warnings,
    merge_candidates: mergeCandidates,
    warning_dispositions: warningDispositions,
    disposition_errors: dispositionErrors,
    merge_matching_size: mergeMatchingSize,
    suggested_unit_count: suggestedUnitCount,
    estimate,
    dag: schedule,
  };
}

export function checkPlanFile(planPath, options = {}) {
  if (typeof planPath !== "string" || planPath.trim() === "") {
    return {
      ok: false,
      plan_check: "FAIL",
      plan_path: planPath ?? null,
      source: "invalid-path",
      unit_count: 0,
      execution_units: [],
      tasks: [],
      planning_mode: null,
      errors: [
        {
          code: "INVALID_PLAN_PATH",
          message: "plan path must be a non-empty string",
        },
      ],
      warnings: [],
      merge_candidates: [],
      warning_dispositions: [],
      disposition_errors: [],
      merge_matching_size: 0,
      suggested_unit_count: 0,
      estimate: estimateAgentCalls({ units: 1 }),
    };
  }
  const absolute = path.resolve(planPath);
  if (!fs.existsSync(absolute)) {
    return {
      ok: false,
      plan_check: "FAIL",
      plan_path: planPath,
      source: "missing",
      unit_count: 0,
      execution_units: [],
      tasks: [],
      planning_mode: null,
      errors: [{ code: "PLAN_NOT_FOUND", message: `plan file not found: ${planPath}` }],
      warnings: [],
      merge_candidates: [],
      warning_dispositions: [],
      disposition_errors: [],
      merge_matching_size: 0,
      suggested_unit_count: 0,
      estimate: estimateAgentCalls({ units: 1 }),
    };
  }
  const result = checkPlan(fs.readFileSync(absolute, "utf8"), {
    ...options,
    planPath: absolute,
  });
  return { ...result, plan_path: planPath };
}
