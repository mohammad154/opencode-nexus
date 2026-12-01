import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  selectFastPath,
  isDirectFastPath,
  directReviewRequired,
  noteDirectVerification,
} from "../scripts/lib/fast-path.js";
import {
  assessToolEdit,
  assessDirectModeTask,
  assessOrchestratorEdit,
} from "../scripts/lib/orchestrator-edit.js";
import { resolveNextAction } from "../scripts/lib/next-action.js";
import {
  buildRunGateReminder,
  shouldInjectControlPlaneLoop,
} from "../scripts/lib/run-gate.js";
import { planAdvanceStep } from "../scripts/lib/advance.js";
import {
  createSubagentWatchdog,
  recordSubagentTimeout,
  readSubagentTimeouts,
  DEFAULT_ROLE_BUDGETS_MS,
} from "../scripts/lib/subagent-budget.js";

const directState = {
  state: "IMPLEMENTING",
  run_id: "direct-1",
  fast_path: {
    enabled: true,
    mode: "direct",
    reviewer: "on-second-failure-or-high",
    child_agents: false,
    control_plane_loop: false,
    orchestrator_edit_lines: null,
    session_plan: "Goal: ship\nNon-goals: none\nFiles: src/app.js\nCheck: npm test\nStop: escalate",
  },
};

test("selectFastPath marks direct mode as single-agent with no edit cap", () => {
  const decision = selectFastPath(
    { execution_mode: "direct" },
    { workspace: { repo_history: false, test_suite: false } },
  );
  assert.equal(decision.mode, "direct");
  assert.equal(decision.orchestrator_edit_lines, null);
  assert.equal(decision.child_agents, false);
  assert.equal(decision.control_plane_loop, false);
  assert.equal(decision.plan_advisor, false);
  assert.equal(decision.reviewer, "on-second-failure-or-high");
});

test("direct mode denies Task dispatch of implementer, reviewer, and plan-advisor", () => {
  for (const agent of ["implementer", "reviewer", "plan-advisor"]) {
    const decision = assessToolEdit({
      agent: "orchestrator",
      worktree: "/tmp",
      input: { tool: "task" },
      args: { agent },
      runState: directState,
    });
    assert.equal(decision.ok, false, agent);
    assert.match(decision.reason, /single-agent|do not dispatch/i);
  }
  const unknown = assessDirectModeTask({
    agent: "orchestrator",
    tool: "task",
    args: { prompt: "do something" },
    runState: directState,
  });
  assert.equal(unknown.ok, false);
  const standard = assessDirectModeTask({
    agent: "orchestrator",
    tool: "task",
    args: { agent: "implementer" },
    runState: { fast_path: { mode: "standard", enabled: true } },
  });
  assert.equal(standard, null);
});

test("direct mode allows a large orchestrator production edit with no 20-line cap", () => {
  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-direct-edit-"));
  try {
    const huge = assessToolEdit({
      agent: "orchestrator",
      worktree,
      input: { tool: "write" },
      args: {
        filePath: "src/app.js",
        content: Array.from({ length: 200 }, (_, i) => `line ${i}`).join("\n"),
      },
      runState: directState,
    });
    assert.equal(huge.ok, true, huge.reason);
    assert.equal(huge.reason, "direct-edit");

    const byPath = assessOrchestratorEdit({
      worktree,
      filePath: "src/app.js",
      args: {
        content: Array.from({ length: 100 }, () => "x").join("\n"),
      },
      runState: directState,
      lineLimit: null,
    });
    assert.equal(byPath.ok, true, byPath.reason);
  } finally {
    fs.rmSync(worktree, { recursive: true, force: true });
  }
});

test("direct IMPLEMENTING next-action has no child agent and no line-cap instruction", () => {
  const next = resolveNextAction(directState);
  assert.equal(next.action, "direct_execute");
  assert.equal(next.agent, null);
  assert.doesNotMatch(next.instruction, /20 lines|Task-dispatch one implementer|dispatch one implementer/i);
  assert.match(next.instruction, /single-agent|Edit the work yourself/i);
  assert.doesNotMatch(next.instruction, /REQUIRED_DISPATCH/);
});

test("direct REVIEWING is in-session self-review, not a child reviewer", () => {
  let state = {
    ...directState,
    state: "REVIEWING",
    verification: { status: "PASSED", phase: "TASK" },
    fast_path: { ...directState.fast_path, check_failures: 2 },
  };
  assert.equal(directReviewRequired(state), true);
  const next = resolveNextAction(state);
  assert.equal(next.action, "direct_review");
  assert.equal(next.agent, null);
  assert.match(next.instruction, /in-session|yourself/i);
  assert.match(next.instruction, /Do not Task-dispatch a reviewer/i);
  assert.doesNotMatch(next.instruction, /REQUIRED NOW:.*Task-dispatch agent: reviewer/i);

  const planned = planAdvanceStep(next, {
    state,
    unit: null,
    unit_acceptance: [],
    unit_targets: [],
  });
  assert.equal(planned.stop.boundary, "SELF");
  assert.equal(planned.stop.reason_code, "DIRECT_REVIEW");
});

test("direct mode skips the per-turn control-plane gate injection", () => {
  assert.equal(shouldInjectControlPlaneLoop(directState), false);
  assert.equal(
    shouldInjectControlPlaneLoop({
      state: "IMPLEMENTING",
      fast_path: { mode: "standard", enabled: true },
    }),
    true,
  );
  assert.equal(buildRunGateReminder(directState), null);
  assert.equal(
    buildRunGateReminder(directState, { forceDirectGate: true, includeNextAction: false }),
    [
      "## Nexus Direct Mode",
      "Active run direct-1 is in IMPLEMENTING.",
      "Single-agent: edit and check in this session. No child Task dispatch. No nexus next loop.",
    ].join("\n"),
  );

  const standardGate = buildRunGateReminder({
    state: "IMPLEMENTING",
    run_id: "std",
  });
  assert.match(standardGate, /Nexus Next Action/);
  assert.match(standardGate, /REQUIRED_DISPATCH: implementer/);
});

test("standard-path child watchdog aborts the child and records TIMED_OUT", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-budget-abort-"));
  const aborted = [];
  const timers = [];
  const watchdog = createSubagentWatchdog({
    budgets: {
      "plan-advisor": DEFAULT_ROLE_BUDGETS_MS["plan-advisor"],
      reviewer: 25,
      implementer: DEFAULT_ROLE_BUDGETS_MS.implementer,
    },
    schedule(fn) {
      timers.push(fn);
      return timers.length;
    },
    cancel() {},
    now: () => 1_000,
    abortChild(sessionID) {
      aborted.push(sessionID);
      return Promise.resolve({ aborted: true });
    },
    onTimeout(event) {
      recordSubagentTimeout(root, {
        ...event,
        run_id: "std-run",
        unit: "unit-1",
      });
    },
  });
  watchdog.before(
    { tool: "task", callID: "call-r1", sessionID: "parent" },
    { args: { agent: "reviewer" } },
  );
  watchdog.noteChildSession("parent", "child-reviewer", "call-r1");
  assert.equal(timers.length, 1);
  timers[0]();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(aborted, ["child-reviewer"]);
  const saved = readSubagentTimeouts(root, "std-run");
  assert.equal(saved.reviewer.status, "TIMED_OUT");
  assert.equal(saved.reviewer.run_id, "std-run");
  fs.rmSync(root, { recursive: true, force: true });
});

test("second check failure still requires review, first does not", () => {
  let state = { fast_path: { mode: "direct", enabled: true, check_failures: 0 } };
  assert.equal(isDirectFastPath(state), true);
  assert.equal(directReviewRequired(state), false);
  state = noteDirectVerification(state, { failed: true });
  assert.equal(directReviewRequired(state), false);
  state = noteDirectVerification(state, { failed: true });
  assert.equal(directReviewRequired(state), true);
});

test("direct REVIEWING transitions straight to FINAL_VERIFYING with self_review and skips FINAL_REVIEWING", async () => {
  const { transition } = await import("../scripts/lib/state-machine.js");
  const { sealProviderArtifact } = await import("../scripts/lib/artifact-seal.js");
  const { spawnSync } = await import("node:child_process");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-direct-self-review-"));
  try {
    spawnSync("git", ["init", "--quiet"], { cwd: root });
    spawnSync("git", ["config", "user.name", "Nexus Test"], { cwd: root });
    spawnSync("git", ["config", "user.email", "nexus@example.test"], { cwd: root });
    fs.writeFileSync(path.join(root, "app.js"), "export const x = 1;\n");
    spawnSync("git", ["add", "app.js"], { cwd: root });
    spawnSync("git", ["commit", "-qm", "init"], { cwd: root });
    const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).stdout.trim();
    const state = {
      ...directState,
      state: "REVIEWING",
      head_commit: head,
      implementer_commit: head,
      require_post_impact: true,
      verification_status: "PASSED",
      verification: { status: "PASSED", phase: "TASK", worktree_head: head },
      provider_verification: sealProviderArtifact({ ok: true, status: "PASSED" }, head),
      post_impact: sealProviderArtifact({ ok: true, risk: "HIGH" }, head),
      fast_path: { ...directState.fast_path, check_failures: 2 },
    };
    const missing = transition(state, "FINAL_VERIFYING", { worktree: root });
    assert.equal(missing.ok, false);
    assert.match(missing.errors.join("\n"), /self_review/);

    const ok = transition(state, "FINAL_VERIFYING", {
      worktree: root,
      self_review: "Verified all edge cases and output schema.",
    });
    assert.equal(ok.ok, true, JSON.stringify(ok.errors));
    assert.equal(ok.state.state, "FINAL_VERIFYING");
    assert.equal(ok.state.direct_self_review, "Verified all edge cases and output schema.");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
