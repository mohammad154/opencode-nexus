import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { NexusPlugin } from "../../.opencode/plugins/nexus.js";
import { createEmptyRunState, writeRunState } from "../../scripts/lib/migrate-artifacts.js";
import { assessOrchestratorBash } from "../../scripts/lib/orchestrator-bash.js";
import { preflightImplementerHandoff } from "../../scripts/lib/state-machine.js";

const repoRoot = path.resolve(import.meta.dirname, "..", "..");
const runCli = path.join(repoRoot, "scripts", "nexus-run.js");

test("CLI --help flags print usage without creating runs or .opencode state", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-help-safety-"));
  try {
    const checks = [
      [runCli, ["init", "--help"]],
      [runCli, ["verify", "--help"]],
      [runCli, ["classify", "--help"]],
      [path.join(repoRoot, "scripts", "nexus-next.js"), ["--help"]],
      [path.join(repoRoot, "scripts", "nexus-estimate-calls.js"), ["--help"]],
      [path.join(repoRoot, "scripts", "nexus-project-profile.js"), ["--help"]],
    ];
    for (const [script, args] of checks) {
      const r = spawnSync(process.execPath, [script, ...args], {
        cwd: root,
        env: { ...process.env, NEXUS_WORKTREE: root },
        encoding: "utf8",
      });
      assert.equal(r.status, 0, `${script} ${args.join(" ")}: ${r.stderr}`);
      assert.match(r.stdout, /Usage:/);
    }
    assert.equal(fs.existsSync(path.join(root, ".opencode")), false);
    assert.equal(fs.existsSync(path.join(root, ".git")), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("nexus run handoff-template emits valid templates for implementer, reviewer, and plan-advisor", async () => {
  const { normalizeAndValidateHandoff } = await import("../../scripts/lib/migrate-artifacts.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-template-"));
  try {
    for (const role of ["implementer", "reviewer", "plan-advisor"]) {
      const r = spawnSync(process.execPath, [runCli, "handoff-template", "--role", role], {
        cwd: root,
        env: { ...process.env, NEXUS_WORKTREE: root },
        encoding: "utf8",
      });
      assert.equal(r.status, 0, r.stderr);
      const parsed = JSON.parse(r.stdout);
      assert.equal(parsed.agent, role);
      const v = normalizeAndValidateHandoff(role, parsed);
      assert.equal(v.ok, true, `${role} template invalid: ${JSON.stringify(v.errors)}`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("handoff validation errors include field paths and handoff-template hint", () => {
  const errs = preflightImplementerHandoff({
    implementer_handoff: {
      schema_version: "1.1",
      run_id: "r1",
      unit_or_task: "unit-1",
      agent: "implementer",
      base_commit: "abc",
      created_at: "2026-01-01T00:00:00Z",
      status: "DONE",
      commit: "def",
      files_changed: ["a.js"],
      tasks_completed: [{ bad: true }],
      tests: [],
      development_checks: [{ id: "c1", cmd: "npm test", pass: true }],
      drift_check: { drift: "NONE", commit_distance: 0 },
    },
  });
  const msg = errs.join("\n");
  assert.match(msg, /\$\.tasks_completed\[0\]/);
  assert.match(msg, /handoff-template --role implementer/);
});

test("orchestrator bash allows safe test runners and auto-approves direct-mode script execution", async (t) => {
  assert.equal(assessOrchestratorBash("pytest tests/").action, "allow");
  assert.equal(assessOrchestratorBash("python3 -m pytest tests/").action, "allow");
  assert.equal(assessOrchestratorBash("bun test").action, "allow");
  assert.equal(assessOrchestratorBash("cargo test").action, "allow");
  assert.equal(assessOrchestratorBash("go test ./...").action, "allow");
  assert.equal(assessOrchestratorBash("node --test tests/a.test.js").action, "allow");

  // Standard mode still denies arbitrary python3/node scripts
  assert.equal(assessOrchestratorBash("python3 solve.py").ok, false);

  // Direct IMPLEMENTING permits python3/bun/node scripts via direct-bash auto-reply
  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-direct-bash-"));
  t.after(() => fs.rmSync(worktree, { recursive: true, force: true }));
  const replies = [];
  const plugin = await NexusPlugin({
    worktree,
    client: { postSessionIdPermissionsPermissionId: async (reply) => replies.push(reply) },
  });
  writeRunState(
    worktree,
    createEmptyRunState("direct-bash", {
      state: "IMPLEMENTING",
      fast_path: { mode: "direct", enabled: true },
    }),
  );

  await plugin["tool.execute.before"](
    { tool: "bash", agent: "orchestrator", sessionID: "s1", callID: "call-1" },
    { args: { command: "python3 solve.py" } },
  );
  await plugin.event({
    event: {
      type: "permission.asked",
      properties: { permission: "bash", id: "perm-1", sessionID: "s1", tool: { callID: "call-1" } },
    },
  });
  assert.equal(replies.length, 1);
  assert.equal(replies[0].body.response, "once");
});
