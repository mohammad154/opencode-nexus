/**
 * R3-1: the orchestrator cannot discard uncommitted work through checkout.
 *
 * Allowed: `-b <new>`, one existing local branch, or one commit. Everything
 * that restores paths, takes a tree-ish with paths, or passes a discarding flag
 * is denied. A single operand that names a worktree path asks. The static
 * OpenCode rules must not allow anything the checker denies.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { assessOrchestratorBash } from "../scripts/lib/orchestrator-bash.js";
import { agentPermission, evaluatePermissionRules } from "../scripts/lib/permission-match.js";
import { staticCaseFoldGap } from "../scripts/lib/permission-self-test.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const orchestratorBash = agentPermission(
  fs.readFileSync(path.join(repoRoot, "agents", "orchestrator.md"), "utf8"),
).bash;

function git(cwd, args) {
  const result = spawnSync("git", args, {
    cwd,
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
  return result.stdout.trim();
}

function repository() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-checkout-guard-"));
  git(dir, ["init", "-q"]);
  git(dir, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  fs.mkdirSync(path.join(dir, "src"));
  fs.writeFileSync(path.join(dir, "README.md"), "readme\n");
  fs.writeFileSync(path.join(dir, "src", "app.py"), "print(1)\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", "base"]);
  git(dir, ["branch", "feat/existing"]);
  return dir;
}

function verdict(command, worktree) {
  const result = assessOrchestratorBash(command, { worktree });
  return result.ok ? result.action : "deny";
}

const ALLOWED = ["git checkout -b feature/new", "git checkout main", "git checkout feat/existing"];

const DENIED = [
  "git checkout HEAD .",
  "git checkout HEAD src/app.py",
  "git checkout HEAD~1 -- x",
  "git checkout -- src/app.py",
  "git checkout -p",
  "git checkout -f main",
  "git checkout -fb x",
  "git checkout -B main",
  "git checkout --force main",
  "git checkout --orphan fresh",
  "git checkout --ours README.md",
  "git checkout --theirs README.md",
  "git checkout --pathspec-from-file=paths.txt",
  "git checkout -b feature/new main",
  "git checkout .",
];

// Denied by the checker alone: the static rules cannot tell a bad single
// operand from a real branch, so they allow these and the plugin enforces.
const CHECKER_ONLY_DENIED = ["git checkout does-not-exist", "git checkout *.md", "git checkout"];

test("checkout is allowed only for a new branch, an existing branch, or one commit", () => {
  const dir = repository();
  try {
    for (const command of ALLOWED) assert.equal(verdict(command, dir), "allow", command);
    const sha = git(dir, ["rev-parse", "HEAD"]);
    assert.equal(verdict(`git checkout ${sha}`, dir), "allow");
    for (const command of [...DENIED, ...CHECKER_ONLY_DENIED]) {
      assert.equal(verdict(command, dir), "deny", command);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a single operand that names a worktree path asks, and a name that is both a branch and a path follows the branch", () => {
  const dir = repository();
  try {
    assert.equal(verdict("git checkout README.md", dir), "ask");
    assert.equal(verdict("git checkout src/app.py", dir), "ask");
    git(dir, ["branch", "topic"]);
    fs.writeFileSync(path.join(dir, "topic"), "untracked\n");
    assert.equal(verdict("git checkout topic", dir), "allow");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("without a worktree the checkout target cannot be verified and is denied", () => {
  assert.equal(verdict("git checkout main", undefined), "deny");
  assert.equal(verdict("git checkout -b feature/new", undefined), "allow");
});

test("case-folding platforms admit -B only in the static layer, and the checker still denies it", () => {
  assert.equal(staticCaseFoldGap("git checkout -B main", "darwin"), true);
  assert.equal(staticCaseFoldGap("git checkout -B main", "win32"), true);
  assert.equal(staticCaseFoldGap("git checkout -B main", "linux"), false);
  assert.equal(staticCaseFoldGap("git checkout -b feature/new", "darwin"), false);
  assert.equal(evaluatePermissionRules(orchestratorBash, "git checkout -B main", { platform: "darwin" }), "allow");
  assert.equal(evaluatePermissionRules(orchestratorBash, "git checkout -B main", { platform: "linux" }), "deny");
  assert.equal(verdict("git checkout -B main", undefined), "deny");
});

test("OpenCode's static rules never allow a checkout the checker denies", () => {
  for (const command of DENIED) {
    if (staticCaseFoldGap(command)) continue;
    const action = evaluatePermissionRules(orchestratorBash, command);
    // `git checkout -- <path>` is ask so the plugin can present a prompt; the
    // checker still denies an agent-typed `--` form. Everything else stays deny.
    assert.notEqual(action, "allow", command);
    if (command.startsWith("git checkout -- ")) assert.equal(action, "ask", command);
    else assert.equal(action, "deny", command);
  }
  for (const command of ALLOWED) {
    assert.equal(evaluatePermissionRules(orchestratorBash, command), "allow", command);
  }
});
