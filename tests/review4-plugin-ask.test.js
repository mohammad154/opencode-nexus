/**
 * A checker `ask` is an in-session OpenCode permission prompt, not a thrown
 * block. OpenCode 1.19 never calls the plugin `permission.ask` hook; the bash
 * tool prompts after `tool.execute.before` when the command text matches an
 * ask rule. Deny still throws. A path checkout is statically allowed, so the
 * hook rewrites only that ask onto the prompting command.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { NexusPlugin } from "../.opencode/plugins/nexus.js";
import { agentPermission, evaluatePermissionRules } from "../scripts/lib/permission-match.js";
import {
  CHECKOUT_ASK_COMMAND,
  assessOrchestratorBash,
  commandForOrchestratorAsk,
  presentedBashPrompts,
} from "../scripts/lib/orchestrator-bash.js";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const orchestratorBash = agentPermission(
  fs.readFileSync(path.join(repoRoot, "agents", "orchestrator.md"), "utf8"),
).bash;

function repository() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-plugin-ask-"));
  const git = (args) => {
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
  };
  git(["init", "-q"]);
  git(["symbolic-ref", "HEAD", "refs/heads/main"]);
  fs.writeFileSync(path.join(dir, "README.md"), "readme\n");
  git(["add", "."]);
  git(["commit", "-q", "-m", "base"]);
  git(["branch", "feat/existing"]);
  return dir;
}

async function bash(plugin, command) {
  const output = { args: { command } };
  await plugin["tool.execute.before"](
    { sessionID: "orchestrator-session", agent: "orchestrator", tool: "bash" },
    output,
  );
  return output.args.command;
}

test("an ask path checkout is handed to OpenCode's permission prompt", async () => {
  const dir = repository();
  try {
    fs.mkdirSync(path.join(dir, "src"));
    fs.writeFileSync(path.join(dir, "src", "app.py"), "print(1)\n");
    fs.writeFileSync(path.join(dir, "Makefile"), "all:\n");
    const plugin = await NexusPlugin({ worktree: dir });
    for (const target of ["README.md", "src/app.py", "Makefile"]) {
      const presented = await bash(plugin, `git checkout ${target}`);
      assert.equal(presented, `${CHECKOUT_ASK_COMMAND} ${target}`, target);
      assert.equal(evaluatePermissionRules(orchestratorBash, presented), "ask", target);
      assert.equal(presentedBashPrompts(presented, orchestratorBash), true, target);
      assert.equal(assessOrchestratorBash(`git checkout ${target}`, { worktree: dir }).action, "ask", target);
      assert.equal(assessOrchestratorBash(presented, { worktree: dir }).ok, false, target);
    }
    const output = { args: { cmd: "git checkout README.md" } };
    await plugin["tool.execute.before"](
      { sessionID: "orchestrator-session", agent: "orchestrator", tool: "bash" },
      output,
    );
    assert.equal(output.args.cmd, `${CHECKOUT_ASK_COMMAND} README.md`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("an ask that already matches an ask rule is not rewritten", async () => {
  const dir = repository();
  try {
    const plugin = await NexusPlugin({ worktree: dir });
    for (const command of [
      "git push origin feature",
      "git reset --hard",
      "git clean -fd",
      "git worktree add ../lane",
      "git branch -u origin/x",
      "bash scripts/nexus-branch-cleanup.sh --force-discard x",
    ]) {
      assert.equal(await bash(plugin, command), command, command);
      assert.equal(presentedBashPrompts(command, orchestratorBash), true, command);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a compound ask rewrites only the path checkout", () => {
  const dir = repository();
  try {
    const command = "git status && git checkout README.md";
    const presented = commandForOrchestratorAsk(command, { worktree: dir, rules: orchestratorBash });
    assert.equal(presented, `git status && ${CHECKOUT_ASK_COMMAND} README.md`);
    assert.equal(presentedBashPrompts(presented, orchestratorBash), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("approving the prompted checkout restores that one path", () => {
  const dir = repository();
  try {
    fs.writeFileSync(path.join(dir, "README.md"), "dirty\n");
    const presented = commandForOrchestratorAsk("git checkout README.md", {
      worktree: dir,
      rules: orchestratorBash,
    });
    const result = spawnSync("git", ["-C", dir, ...presented.split(" ").slice(1)], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    // Do not require exact LF vs CRLF: core.autocrlf on Windows may rewrite
    // the restored working tree. A clean status for the path is the restore.
    const status = spawnSync("git", ["-C", dir, "status", "--porcelain", "--", "README.md"], {
      encoding: "utf8",
    });
    assert.equal(status.status, 0, status.stderr);
    assert.equal(status.stdout.trim(), "");
    assert.match(fs.readFileSync(path.join(dir, "README.md"), "utf8"), /^readme\r?\n$/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("an agent-typed git -c checkout stays a hard deny", async () => {
  const dir = repository();
  try {
    const plugin = await NexusPlugin({ worktree: dir });
    await assert.rejects(
      bash(plugin, `${CHECKOUT_ASK_COMMAND} README.md`),
      /git options before the subcommand/,
    );
    assert.equal(
      evaluatePermissionRules(orchestratorBash, "git -c core.pager=sh status"),
      "deny",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the plugin blocks an orchestrator checkout that is denied before it runs", async () => {
  const dir = repository();
  try {
    const plugin = await NexusPlugin({ worktree: dir });
    await assert.rejects(bash(plugin, "git checkout HEAD ."), /can discard work/);
    await assert.rejects(bash(plugin, "git checkout -f feat/existing"), /can discard work/);
    await assert.rejects(bash(plugin, "git checkout -B feat/existing"), /can discard work/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the plugin still lets allowed checkouts and tests through", async () => {
  const dir = repository();
  try {
    const plugin = await NexusPlugin({ worktree: dir });
    const sha = spawnSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).stdout.trim();
    spawnSync("git", ["branch", "release-1.2"], { cwd: dir });
    for (const command of [
      "git checkout -b feature/new",
      "git checkout feat/existing",
      "git checkout release-1.2",
      `git checkout ${sha}`,
      "npm test",
    ]) {
      assert.equal(await bash(plugin, command), command, command);
      assert.equal(evaluatePermissionRules(orchestratorBash, command), "allow", command);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
