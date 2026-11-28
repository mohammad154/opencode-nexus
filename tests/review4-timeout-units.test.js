/**
 * Round 4 (R3-2): a reviewer timeout on one unit settles that unit and hands
 * the run to the next owed unit, end to end over the real gates.
 *
 * - A timed-out unit never blocks the units after it: the run advances to the
 *   next unit's TASK_IMPACT_READY instead of skipping to final verification.
 * - FINAL_VERIFYING is reached only once every unit is settled.
 * - COMPLETED succeeds, every unit was implemented, and the final summary
 *   lists the review-timed-out units.
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { recordSubagentTimeout } from "../scripts/lib/subagent-budget.js";
import { convergenceReport, acceptedReviewerTimeout } from "../scripts/lib/traceability.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const nexus = path.join(repoRoot, "bin", "nexus.js");
const roots = [];

after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

function sh(root, command, args) {
  return spawnSync(command, args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, NEXUS_WORKTREE: root, NEXUS_FAST_PATH: "0" },
  });
}
const git = (root, ...args) => String(sh(root, "git", args).stdout || "").trim();

function nx(root, ...args) {
  const r = sh(root, process.execPath, [nexus, ...args]);
  return { status: r.status, text: `${r.stdout}${r.stderr}`, stdout: r.stdout };
}

function runState(root) {
  return JSON.parse(fs.readFileSync(path.join(root, ".opencode", "runs", "conv", "state.json"), "utf8"));
}

function advance(root) {
  const r = nx(root, "advance", "--json", "--run-id", "conv");
  const start = r.text.indexOf("{");
  return { status: r.status, report: start === -1 ? null : JSON.parse(r.text.slice(start)), raw: r.text };
}

function advisor(count) {
  return {
    schema_version: "1.0",
    agent: "plan-advisor",
    calls: 1,
    read_only: true,
    permission_profile: "read-only-bash-allowlist",
    plan_verdict: "KEEP",
    simpler_approach_available: false,
    units: [],
    missing_dependencies: [],
    missing_edge_cases: [],
    risk_misses: [],
    recommended_unit_count: count,
    model: "openai/gpt-5-mini",
  };
}

function unitsFor(count) {
  return Array.from({ length: count }, (_, index) => {
    const k = index + 1;
    return {
      id: `unit-${k}`,
      k,
      src: `src/helper${k}.js`,
      test: `tests/helper${k}.test.js`,
      fn: `clamp${k}`,
      criterion: `clamp${k}(a, b, max) returns max when a + b exceeds max`,
    };
  });
}

function planText(base, units) {
  const count = units.length;
  const lines = [
    `# Plan: clamp ${count} helpers`,
    "",
    "- Planning mode: standard",
    `- Plan commit: ${base}`,
    "",
    "## Goal",
    "Every helper must clamp its result to a caller-provided maximum.",
    "",
    "## Non-goals",
    "- No other helper changes.",
    "",
    "## Plan Check Dispositions",
    "",
    ...units.flatMap((first, index) =>
      units.slice(index + 1).flatMap((second) => [
        "- code: MERGE_CANDIDATE",
        `  units: ${first.id}, ${second.id}`,
        "  decision: KEEP_SEPARATE",
        "  reason_code: PUBLIC_CONTRACT",
        "  reason: each helper is a separately versioned public function.",
        "",
      ]),
    ),
    "## Execution Unit Justification",
    "",
    `Number of units: ${count}`,
    "",
    "Why not fewer:",
    "- each helper is a separately shipped public function with independent callers.",
    "",
    "Why not more:",
    "- tests stay with the behavior they prove.",
    "",
    "## Execution Unit breakdown",
    "",
  ];
  for (const unit of units) {
    lines.push(
      `### Execution Unit ${unit.k}: clamp helper ${unit.k}`,
      `- id: ${unit.id}`,
      "- user_outcome: callers get a clamped result",
      "- independently_shippable: true",
      "- review_boundary: PUBLIC_CONTRACT",
      "- estimated_lines: 20",
      "- Depends on: none",
      "- Evidence:",
      `  - \`${unit.src}:1\` current unclamped implementation`,
      "- Scope:",
      `  - In: \`${unit.src}\`, \`${unit.test}\``,
      "- Acceptance criteria:",
      `  - [ ] ${unit.criterion}`,
      "- Verification gates:",
      "  1. npm test",
      "- STOP conditions:",
      `  - STOP if ${unit.src} no longer exports ${unit.fn}.`,
      "",
    );
  }
  return lines.join("\n");
}

/** A project with `count` independent helpers, planned as `count` units. */
function project(count) {
  const units = unitsFor(count);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-r4-units-"));
  roots.push(root);
  fs.mkdirSync(path.join(root, "src"));
  fs.mkdirSync(path.join(root, "tests"));
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify(
      { name: "lab", version: "1.0.0", type: "module", scripts: { test: "node --test tests/*.test.js" } },
      null,
      2,
    ),
  );
  for (const unit of units) {
    fs.writeFileSync(
      path.join(root, unit.src),
      `export function ${unit.fn}(a, b) {\n  return a + b;\n}\n`,
    );
    fs.writeFileSync(
      path.join(root, unit.test),
      [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        `import { ${unit.fn} } from "../${unit.src}";`,
        "",
        `test("${unit.fn} baseline", () => {`,
        `  assert.equal(${unit.fn}(1, 2), 3);`,
        "});",
        "",
      ].join("\n"),
    );
  }
  git(root, "init");
  git(root, "config", "user.email", "t@example.com");
  git(root, "config", "user.name", "t");
  git(root, "add", ".");
  git(root, "commit", "-m", "base");
  git(root, "checkout", "-q", "-b", "feat/clamp-units");
  const base = git(root, "rev-parse", "HEAD");

  fs.mkdirSync(path.join(root, ".opencode", "plans"), { recursive: true });
  fs.mkdirSync(path.join(root, ".opencode", "handoffs"), { recursive: true });
  fs.writeFileSync(path.join(root, ".opencode", "plans", "PLAN.md"), planText(base, units));

  assert.equal(nx(root, "run", "init", "--run-id", "conv").status, 0);
  assert.equal(
    nx(
      root,
      "run",
      "transition",
      "--to",
      "BRAINSTORMING",
      "--json",
      JSON.stringify({ planning_mode: "standard", unit_count: count, cohesive_unit: false, known_pattern: true, risk: "LOW" }),
    ).status,
    0,
  );
  const planned = nx(
    root,
    "run",
    "transition",
    "--to",
    "PLANNED",
    "--plan-check",
    "--json",
    JSON.stringify({
      planning_mode: "standard",
      plan_exists: true,
      cohesive_unit: false,
      known_pattern: true,
      risk: "LOW",
      unit_count: count,
      plan_advisor: advisor(count),
    }),
  );
  assert.equal(planned.status, 0, planned.text);
  return { root, base, units };
}

/** Implement one unit: write its helper and test, commit, and write the handoff. */
function implement(root, unit, base) {
  fs.writeFileSync(
    path.join(root, unit.src),
    [
      `export function ${unit.fn}(a, b, max = Number.POSITIVE_INFINITY) {`,
      "  const total = a + b;",
      "  return total > max ? max : total;",
      "}",
      "",
    ].join("\n"),
  );
  fs.appendFileSync(
    path.join(root, unit.test),
    [`test("${unit.fn} clamps", () => {`, `  assert.equal(${unit.fn}(5, 5, 7), 7);`, "});", ""].join("\n"),
  );
  git(root, "add", ".");
  git(root, "commit", "-m", `${unit.id}: clamp`);
  const commit = git(root, "rev-parse", "HEAD");
  fs.writeFileSync(
    path.join(root, ".opencode", "handoffs", "conv-implementer.json"),
    JSON.stringify(
      {
        schema_version: "1.1",
        run_id: "conv",
        unit_or_task: unit.id,
        agent: "implementer",
        base_commit: base,
        created_at: new Date().toISOString(),
        status: "DONE",
        commit,
        files_changed: [unit.src, unit.test],
        allowed_files: [unit.src, unit.test],
        tests: [{ name: `${unit.id} clamps`, file: unit.test, status: "PASS" }],
        verification_gates: [{ id: "unit", cmd: "npm test", pass: true }],
        drift_check: { plan_commit: base, current_head: commit, pass: true },
        impact: { risk: "MEDIUM", verified: true, callers_checked: [unit.test] },
      },
      null,
      2,
    ),
  );
  return commit;
}

/** Approve one unit's task review at `commit`. */
function review(root, unit, base, commit) {
  fs.writeFileSync(
    path.join(root, ".opencode", "handoffs", "conv-reviewer.json"),
    JSON.stringify(
      {
        schema_version: "1.2",
        run_id: "conv",
        unit_or_task: unit.id,
        agent: "reviewer",
        base_commit: base,
        created_at: new Date().toISOString(),
        verdict: "APPROVED",
        review_scope: "task",
        reviewed_commit: commit,
        files_reviewed: [unit.src, unit.test],
        files_skipped: [],
        impact: { pass: true, risk: "MEDIUM" },
        acceptance: [
          {
            id: `${unit.id}/AC1`,
            criterion: unit.criterion,
            status: "PASS",
            evidence: [{ file: unit.src, line: 3, reason: "clamps at max" }],
          },
        ],
        checks: [
          { category: "correctness", status: "PASS", evidence: `${unit.src}:3 clamp branch` },
          { category: "test_quality", status: "PASS", evidence: `${unit.test} asserts the clamp` },
          { category: "impact", status: "PASS", evidence: "the only caller is the test" },
        ],
        findings: [],
        adversarial_checks: [
          {
            hypothesis: "the default max could change two-argument behavior",
            result: "PASS",
            evidence: `${unit.src}:1 defaults max to Infinity`,
          },
        ],
      },
      null,
      2,
    ),
  );
}

/** The whole-branch final review, reporting every unit's criterion by its stable id. */
function reviewFinal(root, units, base, commit) {
  fs.writeFileSync(
    path.join(root, ".opencode", "handoffs", "conv-reviewer.json"),
    JSON.stringify(
      {
        schema_version: "1.2",
        run_id: "conv",
        unit_or_task: units[units.length - 1].id,
        agent: "reviewer",
        base_commit: base,
        created_at: new Date().toISOString(),
        verdict: "APPROVED",
        review_scope: "final",
        reviewed_commit: commit,
        files_reviewed: units.flatMap((unit) => [unit.src, unit.test]),
        files_skipped: [],
        impact: { pass: true, risk: "MEDIUM" },
        acceptance: units.map((unit) => ({
          id: `${unit.id}/AC1`,
          criterion: unit.criterion,
          status: "PASS",
          evidence: [{ file: unit.src, line: 3, reason: "clamps at max" }],
        })),
        checks: [
          { category: "correctness", status: "PASS", evidence: "every helper clamps" },
          { category: "test_quality", status: "PASS", evidence: "each helper has a clamp test" },
          { category: "impact", status: "PASS", evidence: "no shared caller between the helpers" },
          { category: "scope", status: "PASS", evidence: "only the planned files changed" },
        ],
        findings: [],
        adversarial_checks: [
          {
            hypothesis: "the units could interact through a shared helper",
            result: "PASS",
            evidence: "the helpers share no import",
          },
        ],
      },
      null,
      2,
    ),
  );
}

/**
 * Walk the plan in order, one unit at a time. `timeoutUnit` (1-based) names the
 * unit whose reviewer times out after it was implemented; every other unit is
 * approved. Returns the last advance report, which must be COMPLETED.
 */
function drive(root, units, base, timeoutUnit) {
  let step = advance(root);
  assert.equal(step.status, 0, step.raw);
  for (const unit of units) {
    assert.equal(step.report.stopped.dispatch.agent, "implementer", step.raw);
    assert.equal(step.report.stopped.dispatch.unit_or_task, unit.id, step.raw);
    const unitBase = git(root, "rev-parse", "HEAD");
    const commit = implement(root, unit, unitBase);
    step = advance(root);
    assert.equal(step.status, 0, step.raw);
    assert.equal(step.report.stopped.dispatch.agent, "reviewer", step.raw);
    if (unit.k === timeoutUnit) {
      recordSubagentTimeout(root, { run_id: "conv", role: "reviewer", unit: unit.id, callID: `${unit.id}-timeout` });
    } else {
      review(root, unit, base, commit);
    }
    step = advance(root);
    assert.equal(step.status, 0, step.raw);
  }
  for (let turn = 0; turn < 6 && step.report.state !== "COMPLETED"; turn += 1) {
    if (step.report.state === "FINAL_REVIEWING") {
      assert.equal(step.report.stopped.dispatch.review_scope, "final", step.raw);
      reviewFinal(root, units, base, git(root, "rev-parse", "HEAD"));
    }
    step = advance(root);
    assert.equal(step.status, 0, step.raw);
  }
  assert.equal(step.report.state, "COMPLETED", step.raw);
  return step;
}

function assertEveryUnitImplemented(root, units) {
  for (const unit of units) {
    assert.match(fs.readFileSync(path.join(root, unit.src), "utf8"), /max/, `${unit.id} was not implemented`);
  }
}

function assertTraceSettles(root, timedOut) {
  const trace = nx(root, "trace", "--json", "--run-id", "conv");
  assert.equal(trace.status, 0, trace.text);
  const report = JSON.parse(trace.stdout);
  assert.equal(report.ok, true);
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.review_timed_out_units, timedOut);
}

test("a two-unit run with a timeout on unit-1 reaches COMPLETED through unit-2", () => {
  const { root, base, units } = project(2);
  const step = drive(root, units, base, 1);
  assert.deepEqual(step.report.stopped.review_timed_out_units, ["unit-1"]);
  assertEveryUnitImplemented(root, units);
  assertTraceSettles(root, ["unit-1"]);
});

test("a two-unit run with a timeout on unit-2 reaches COMPLETED", () => {
  const { root, base, units } = project(2);
  const step = drive(root, units, base, 2);
  assert.deepEqual(step.report.stopped.review_timed_out_units, ["unit-2"]);
  assertEveryUnitImplemented(root, units);
  assertTraceSettles(root, ["unit-2"]);
});

for (const [label, timeoutUnit] of [
  ["first", 1],
  ["middle", 2],
  ["last", 3],
]) {
  test(`a three-unit run with a timeout on the ${label} unit reaches COMPLETED`, () => {
    const { root, base, units } = project(3);
    const step = drive(root, units, base, timeoutUnit);
    assert.deepEqual(step.report.stopped.review_timed_out_units, [`unit-${timeoutUnit}`]);
    assertEveryUnitImplemented(root, units);
    assertTraceSettles(root, [`unit-${timeoutUnit}`]);
  });
}

test("a timeout on unit-1 does not let the run skip unit-2 to final verification", () => {
  const { root, units } = project(2);
  let step = advance(root);
  implement(root, units[0], git(root, "rev-parse", "HEAD"));
  step = advance(root);
  assert.equal(step.report.stopped.dispatch.agent, "reviewer", step.raw);
  recordSubagentTimeout(root, { run_id: "conv", role: "reviewer", unit: "unit-1", callID: "unit-1-timeout" });

  const premature = nx(root, "run", "transition", "--to", "FINAL_VERIFYING", "--run-id", "conv");
  assert.notEqual(premature.status, 0, premature.text);
  assert.match(premature.text, /unit-2 still owes an implementation pass/);

  step = advance(root);
  assert.equal(step.status, 0, step.raw);
  assert.equal(step.report.next.action, "dispatch_implementer", step.raw);
  assert.equal(step.report.stopped.dispatch.unit_or_task, "unit-2", step.raw);
  assert.notEqual(runState(root).state, "FINAL_VERIFYING", step.raw);
});

const OLD = "2026-01-01T00:00:00.000Z";
const LATER = "2026-01-02T00:00:00.000Z";
const TIMEOUT = { status: "TIMED_OUT", role: "reviewer", run_id: "conv", attempts: 1, exhausted: false, at: "2026-01-01T12:00:00.000Z" };

function approvedUnit(id, criterion) {
  return {
    id,
    verdict: "APPROVED",
    reviewed_commit: "a".repeat(40),
    acceptance_criteria: [criterion],
    review_handoff: {
      unit_or_task: id,
      created_at: OLD,
      acceptance: [{ id: `${id}/AC1`, criterion, status: "PASS", evidence: [{ file: "src/x.js", line: 1 }] }],
    },
  };
}

test("a requirement carried only by a timed-out unit still blocks COMPLETED", () => {
  const units = [
    { id: "unit-1", covers: "R1", acceptance_criteria: ["sum clamps"] },
    { id: "unit-2", covers: "R2", acceptance_criteria: ["avg clamps"] },
  ];
  const state = {
    run_id: "conv",
    state: "FINAL_VERIFYING",
    execution_units: units,
    units,
    tasks: units,
    requirements: [
      { id: "R1", text: "a caller can clamp a sum" },
      { id: "R2", text: "a caller can clamp an average" },
    ],
    task_history: [approvedUnit("unit-1", "sum clamps")],
  };
  const report = convergenceReport(state, {
    label: "COMPLETED",
    reviewerTimeouts: { "unit-2": { ...TIMEOUT, unit: "unit-2" } },
  });
  assert.deepEqual(report.accepted_timeouts.map((entry) => entry.unit), ["unit-2"]);
  assert.match(report.errors.join(" | "), /requires demonstrated coverage for every declared requirement; missing: R2/);
  assert.doesNotMatch(report.errors.join(" | "), /R1/);
});

test("a timeout older than the last review of its unit does not stand", () => {
  const record = { ...TIMEOUT, unit: "unit-2" };
  const base = {
    run_id: "conv",
    state: "REVIEWING",
    execution_units: [{ id: "unit-1" }, { id: "unit-2" }],
    current_unit: "unit-2",
    task_history: [],
  };
  const newerReview = {
    ...base,
    last_review_handoff: { unit_or_task: "unit-2", verdict: "REQUEST_CHANGES", created_at: LATER },
  };
  assert.equal(acceptedReviewerTimeout(newerReview, "unit-2", record), false);

  const otherUnitReview = {
    ...base,
    last_review_handoff: { unit_or_task: "unit-1", verdict: "APPROVED", created_at: LATER },
  };
  assert.equal(acceptedReviewerTimeout(otherUnitReview, "unit-2", record), true);
});
