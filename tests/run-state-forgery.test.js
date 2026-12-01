/**
 * B1: orchestrator edits must never rewrite CLI-owned run state.
 *
 * Direct mode trusts `fast_path.mode` in `.opencode/runs/<id>/state.json`. If
 * the orchestrator could write that file with its edit tool, a standard run
 * could forge itself into direct mode and get unlimited production edits. The
 * plugin denies those writes in every mode, through every edit tool and path form.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { NexusPlugin } from "../.opencode/plugins/nexus.js";
import {
  assessOrchestratorEdit,
  isRunStateControlPath,
} from "../scripts/lib/orchestrator-edit.js";

process.env.NEXUS_STATE_DIR ||= fs.mkdtempSync(path.join(os.tmpdir(), "nexus-forgery-state-"));

const nexusBin = fileURLToPath(new URL("../bin/nexus.js", import.meta.url));
const RUN_ID = "forge-1";
const STATE_REL = `.opencode/runs/${RUN_ID}/state.json`;

function git(dir, args) {
  const result = spawnSync("git", args, {
    cwd: dir,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "nexus",
      GIT_AUTHOR_EMAIL: "nexus@example.com",
      GIT_COMMITTER_NAME: "nexus",
      GIT_COMMITTER_EMAIL: "nexus@example.com",
    },
  });
  assert.equal(result.status, 0, result.stderr);
}

function initRun(dir, runId = RUN_ID, extraArgs = []) {
  const result = spawnSync(process.execPath, [nexusBin, "run", "init", "--run-id", runId, ...extraArgs], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, NEXUS_WORKTREE: dir },
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

function readState(dir, runId = RUN_ID) {
  return JSON.parse(fs.readFileSync(path.join(dir, ".opencode", "runs", runId, "state.json"), "utf8"));
}

function standardRepository() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-forgery-standard-"));
  git(dir, ["init", "-q"]);
  git(dir, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  fs.mkdirSync(path.join(dir, "src"));
  fs.writeFileSync(path.join(dir, "src", "app.js"), "export const app = 1;\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", "base"]);
  initRun(dir);
  assert.equal(readState(dir).fast_path.mode, "standard", "fixture must be a standard run");
  return dir;
}

function directWorkspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-forgery-direct-"));
  fs.mkdirSync(path.join(dir, "src"));
  fs.writeFileSync(path.join(dir, "src", "app.js"), "export const app = 1;\n");
  initRun(dir, "direct-1", ["--direct"]);
  assert.equal(readState(dir, "direct-1").fast_path.mode, "direct", "fixture must be a direct run");
  return dir;
}

function forgedDirectState(dir) {
  const forged = readState(dir);
  return {
    ...forged,
    fast_path: { ...forged.fast_path, mode: "direct", enabled: true, child_agents: false },
  };
}

function hook(plugin, tool, args) {
  return plugin["tool.execute.before"](
    { sessionID: "orchestrator-session", agent: "orchestrator", tool },
    { args },
  );
}

function linesOf(count, prefix = "line") {
  return Array.from({ length: count }, (_, i) => `${prefix} ${i}`).join("\n");
}

test("a standard run denies every orchestrator write to its state.json, whatever the path form", async () => {
  const dir = standardRepository();
  try {
    const plugin = await NexusPlugin({ worktree: dir });
    const forged = JSON.stringify(forgedDirectState(dir), null, 2);
    const absolute = path.join(dir, STATE_REL);
    const upper = STATE_REL.replace(".opencode", ".OPENCODE").replace("runs", "RUNS");
    const patch = `*** Begin Patch\n*** Update File: ${STATE_REL}\n@@\n-x\n+y\n*** End Patch`;

    await assert.rejects(hook(plugin, "write", { filePath: STATE_REL, content: forged }), /run state/);
    await assert.rejects(hook(plugin, "write", { filePath: absolute, content: forged }), /run state/);
    await assert.rejects(hook(plugin, "write", { filePath: `./${STATE_REL}`, content: forged }), /run state/);
    await assert.rejects(hook(plugin, "write", { filePath: upper, content: forged }), /run state/);
    await assert.rejects(hook(plugin, "edit", { filePath: STATE_REL, oldString: "x", newString: "y" }), /run state/);
    await assert.rejects(
      hook(plugin, "multiedit", { edits: [{ filePath: STATE_REL, oldString: "x", newString: "y" }] }),
      /run state/,
    );
    await assert.rejects(hook(plugin, "apply_patch", { patchText: patch }), /run state/);

    assert.equal(readState(dir).fast_path.mode, "standard", "a denied write must not change state.json");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a standard run cannot unlock unlimited production edits by forging its state", async () => {
  const dir = standardRepository();
  try {
    const plugin = await NexusPlugin({ worktree: dir });
    const forged = JSON.stringify(forgedDirectState(dir), null, 2);

    await assert.rejects(hook(plugin, "write", { filePath: STATE_REL, content: forged }), /run state/);
    await assert.rejects(
      hook(plugin, "write", { filePath: "src/app.js", content: linesOf(500) }),
      /production edits require direct mode/,
    );
    await assert.rejects(
      hook(plugin, "write", { filePath: "src/app.js", content: linesOf(1) }),
      /production edits require direct mode/,
    );
    assert.equal(readState(dir).fast_path.mode, "standard");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a forged direct runState still cannot write run state or the active-run pointer", () => {
  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-forgery-unit-"));
  try {
    const directState = { state: "IMPLEMENTING", run_id: RUN_ID, fast_path: { enabled: true, mode: "direct" } };
    for (const filePath of [
      STATE_REL,
      `.opencode/runs/${RUN_ID}/verification.json`,
      ".opencode/runs/other-run/state.json",
      ".opencode/active-run",
      ".Opencode/Active-Run",
    ]) {
      const decision = assessOrchestratorEdit({ worktree, filePath, runState: directState });
      assert.equal(decision.ok, false, filePath);
      assert.equal(decision.action, "deny", filePath);
      assert.match(decision.reason, /run state/, filePath);
    }
  } finally {
    fs.rmSync(worktree, { recursive: true, force: true });
  }
});

test("a symlink that resolves into run state is denied even in direct mode", { skip: process.platform === "win32" }, () => {
  const dir = directWorkspace();
  try {
    fs.symlinkSync(path.join("..", ".opencode", "runs", "direct-1", "state.json"), path.join(dir, "src", "state-link.json"));
    const decision = assessOrchestratorEdit({
      worktree: dir,
      filePath: "src/state-link.json",
      runState: readState(dir, "direct-1"),
    });
    assert.equal(decision.ok, false);
    assert.match(decision.reason, /run state/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("direct mode keeps unlimited production edits and the normal control-plane writes", async () => {
  const dir = directWorkspace();
  try {
    const plugin = await NexusPlugin({ worktree: dir });
    await hook(plugin, "write", { filePath: "src/app.js", content: linesOf(500) });
    await hook(plugin, "write", { filePath: ".opencode/handoffs/task-1.json", content: "{}" });
    await hook(plugin, "write", { filePath: ".opencode/plans/PLAN.md", content: "# plan\n" });
    await hook(plugin, "write", { filePath: ".opencode/CONTEXT.md", content: "context\n" });
    await hook(plugin, "write", { filePath: "AGENTS.md", content: "rules\n" });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("standard orchestrator control-plane writes outside run state stay allowed", async () => {
  const dir = standardRepository();
  try {
    const plugin = await NexusPlugin({ worktree: dir });
    await hook(plugin, "write", { filePath: ".opencode/handoffs/task-1.json", content: "{}" });
    await hook(plugin, "write", { filePath: ".opencode/plans/PLAN.md", content: "# plan\n" });
    await hook(plugin, "write", { filePath: ".opencode/CONTEXT.md", content: "context\n" });
    await hook(plugin, "write", { filePath: "AGENTS.md", content: "rules\n" });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("isRunStateControlPath matches run state only, case-insensitively", () => {
  assert.equal(isRunStateControlPath(".opencode/runs/r1/state.json"), true);
  assert.equal(isRunStateControlPath("./.opencode/runs"), true);
  assert.equal(isRunStateControlPath(".OPENCODE/RUNS/r1/state.json"), true);
  assert.equal(isRunStateControlPath(".opencode/active-run"), true);
  assert.equal(isRunStateControlPath(".opencode/active-runner.txt"), false);
  assert.equal(isRunStateControlPath(".opencode/runsnapshot/x.json"), false);
  assert.equal(isRunStateControlPath(".opencode/handoffs/task.json"), false);
  assert.equal(isRunStateControlPath("src/runs/state.json"), false);
});
