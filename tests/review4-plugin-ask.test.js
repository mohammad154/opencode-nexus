/**
 * A checker `ask` is an in-session OpenCode permission prompt, not a thrown
 * block. OpenCode 1.19 never calls the plugin `permission.ask` hook; the bash
 * tool prompts after `tool.execute.before` when the command text matches an
 * ask rule. Deny still throws. A path checkout is statically allowed, so the
 * hook rewrites only that ask onto `git checkout -- <path>`, whose Always
 * prefix is `git checkout *` rather than `git -c *`.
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
  openCodeGitAlwaysPattern,
  presentedBashPrompts,
} from "../scripts/lib/orchestrator-bash.js";
import { assessToolEdit } from "../scripts/lib/orchestrator-edit.js";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const orchestratorBash = agentPermission(
  fs.readFileSync(path.join(repoRoot, "agents", "orchestrator.md"), "utf8"),
).bash;
const reviewerBash = agentPermission(
  fs.readFileSync(path.join(repoRoot, "agents", "reviewer.md"), "utf8"),
).bash;
const planAdvisorBash = agentPermission(
  fs.readFileSync(path.join(repoRoot, "agents", "plan-advisor.md"), "utf8"),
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

async function bash(plugin, command, agent = "orchestrator") {
  const output = { args: { command } };
  await plugin["tool.execute.before"](
    { sessionID: `${agent}-session`, agent, tool: "bash" },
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
      assert.equal(openCodeGitAlwaysPattern(presented), "git checkout *", target);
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

test("an agent-typed git -c or git checkout -- stays a hard deny", async () => {
  const dir = repository();
  try {
    const plugin = await NexusPlugin({ worktree: dir });
    await assert.rejects(
      bash(plugin, `${CHECKOUT_ASK_COMMAND} README.md`),
      /can discard work|flags/,
    );
    await assert.rejects(
      bash(plugin, "git -c advice.detachedHead=false checkout README.md"),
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

test("the prompted checkout Always pattern is git checkout *, not git -c *", () => {
  const presented = `${CHECKOUT_ASK_COMMAND} README.md`;
  assert.equal(openCodeGitAlwaysPattern(presented), "git checkout *");
  assert.notEqual(openCodeGitAlwaysPattern(presented), "git -c *");
  assert.equal(
    openCodeGitAlwaysPattern("git -c advice.detachedHead=false checkout README.md"),
    "git -c *",
  );
});

test("a simulated git -c * Always approval cannot widen the reviewer or plan-advisor", async () => {
  const dir = repository();
  try {
    const plugin = await NexusPlugin({ worktree: dir });
    const payloads = [
      "git -c alias.x='!touch /tmp/pwned' x",
      "git -c core.pager='sh -c id' log",
      "git -c advice.detachedHead=false checkout HEAD .",
      "git checkout HEAD .",
      "git checkout -- README.md",
    ];
    for (const agent of ["reviewer", "plan-advisor"]) {
      const rules = agent === "reviewer" ? reviewerBash : planAdvisorBash;
      const withAlways = { ...rules, "git -c *": "allow", "git checkout *": "allow" };
      for (const command of payloads) {
        assert.equal(
          evaluatePermissionRules(withAlways, command),
          "allow",
          `${agent} OpenCode would allow ${command} after Always`,
        );
        const decision = assessToolEdit({
          agent,
          worktree: dir,
          input: { tool: "bash" },
          args: { command },
        });
        assert.equal(decision?.ok, false, `${agent} plugin must deny ${command}`);
        await assert.rejects(bash(plugin, command, agent), /allowlist|discard|options/, command);
      }
      assert.equal(
        assessToolEdit({
          agent,
          worktree: dir,
          input: { tool: "bash" },
          args: { command: "git status" },
        })?.ok,
        true,
        `${agent} still allows git status`,
      );
    }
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

test("reviewer and plan-advisor bash guard blocks chained Always-enabled payloads", async () => {
  const dir = repository();
  try {
    const plugin = await NexusPlugin({ worktree: dir });

    const payloads = [
      "git log && git -c alias.x='!touch /tmp/r6pwn' x",
      "git status; git checkout HEAD .",
      "git log | git -c core.pager='sh -c id' log",
      "rg foo . && git checkout -- src/app.py",
      "grep -r foo . || git -c alias.y='!id' y",
      "git log & git -c alias.x='!touch /tmp/r6pwn2' x",
      // Redirection and substitutions should be denied outright, even when
      // the command text begins with an otherwise-allowed prefix.
      "git status > out",
      "git log $(echo pwn)",
    ];

    for (const agent of ["reviewer", "plan-advisor"]) {
      const rules = agent === "reviewer" ? reviewerBash : planAdvisorBash;
      const withAlways = {
        ...rules,
        "git -c *": "allow",
        "git checkout *": "allow",
      };

      for (const command of payloads) {
        assert.equal(
          evaluatePermissionRules(withAlways, command),
          "allow",
          `${agent} OpenCode would allow ${command} after Always`,
        );

        const decision = assessToolEdit({
          agent,
          worktree: dir,
          input: { tool: "bash" },
          args: { command },
        });
        assert.equal(decision?.ok, false, `${agent} plugin must deny ${command}`);

        await assert.rejects(
          bash(plugin, command, agent),
          /allowlist|outside this agent|invalid bash command|substitution|redirection/i,
          command,
        );
      }

      // A plain allowed command must still pass.
      const allowedDecision = assessToolEdit({
        agent,
        worktree: dir,
        input: { tool: "bash" },
        args: { command: "git status" },
      });
      assert.equal(allowedDecision?.ok, true, `${agent} still allows git status`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
