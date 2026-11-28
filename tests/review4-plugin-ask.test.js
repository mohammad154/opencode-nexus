/**
 * R3-1: the plugin enforces a checker `ask` verdict, not only `deny`.
 *
 * The bash checker returns `ok: true, action: "ask"` for a path restore. Before
 * this fix the plugin let that through, so the command ran. The hook must now
 * throw for `ask` as it does for `deny`, and allowed commands must still pass.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { NexusPlugin } from "../.opencode/plugins/nexus.js";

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
  return plugin["tool.execute.before"](
    { sessionID: "orchestrator-session", agent: "orchestrator", tool: "bash" },
    { args: { command } },
  );
}

test("the plugin blocks an orchestrator checkout that asks before it runs", async () => {
  const dir = repository();
  try {
    const plugin = await NexusPlugin({ worktree: dir });
    await assert.rejects(bash(plugin, "git checkout README.md"), /needs the user to approve this command/);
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
    await bash(plugin, "git checkout -b feature/new");
    await bash(plugin, "git checkout feat/existing");
    await bash(plugin, "npm test");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
