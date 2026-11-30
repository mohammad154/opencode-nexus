import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { NexusPlugin } from "../../.opencode/plugins/nexus.js";
import { buildRunGateReminder } from "../../scripts/lib/run-gate.js";
import { createEmptyRunState, latestActiveRunState, writeRunState } from "../../scripts/lib/migrate-artifacts.js";
import { readSubagentTimeouts } from "../../scripts/lib/subagent-budget.js";

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

const FORBIDDEN_V3 = [
  "NEXUS_ROUTER_V3",
  "blast-radius",
  "nexus classify",
  "nexus blast",
  "DIRECT_IMPLEMENTING",
  "Graphify query",
  "fast/balanced/strict",
  "unified-reviewer",
  "spec-reviewer",
  "code-reviewer",
  "integration-reviewer",
  "GRAPH_READY",
  "BLAST_READY",
  "direct_eligible",
  "execution_mode: direct",
];

test("plugin injects V5 compact router and keeps automatic skill routing", async () => {
  const worktree = tempDir("nexus-plugin-");
  const plugin = await NexusPlugin({ worktree });
  const config = {};
  await plugin.config(config);
  assert.ok(config.skills.paths.some((entry) => path.basename(entry) === "skills"));
  const shorthand = { permission: { external_directory: "ask" } };
  await plugin.config(shorthand);
  assert.equal(shorthand.permission.external_directory["*"], "ask");
  const global = { permission: "deny" };
  await plugin.config(global);
  assert.equal(global.permission["*"], "deny");

  const output = {
    messages: [
      {
        info: { role: "user", agent: "orchestrator", sessionID: "session-1" },
        parts: [{ type: "text", text: "work" }],
      },
    ],
  };
  await plugin["experimental.chat.messages.transform"]({}, output);
  const injected = output.messages[0].parts.map((p) => p.text || "").join("\n");
  assert.match(injected, /NEXUS_ROUTER_V5/);
  assert.match(injected, /native skill tool/);
  assert.match(injected, /nexus project-init/);
  assert.match(injected, /nexus run/);
  assert.match(injected, /nexus impact/);
  assert.ok(injected.length < 2800, `router too large: ${injected.length}`);
  assert.equal(injected.includes("The using-nexus skill content below"), false);
  assert.match(injected, /→ nexus-using-nexus/);
  assert.match(injected, /→ nexus-brainstorming/);
  assert.match(injected, /→ nexus-writing-plans/);
  assert.match(injected, /→ nexus-impact-analysis/);
  assert.match(injected, /→ nexus-orchestrating/);
  assert.match(injected, /BRAINSTORMING/);
  assert.match(injected, /TASK_IMPACT_READY/);
  assert.match(injected, /WAITING_FOR_USER/);
  assert.match(injected, /Autonomy:/);
  assert.match(injected, /continue.*same turn/i);
  assert.match(injected, /→ nexus-using-feature-branches/);
  assert.match(injected, /→ nexus-finishing-a-development-branch/);
  assert.match(injected, /→ nexus-reconcile/);
  assert.equal(injected.includes("→ using-nexus"), false);
  assert.equal(injected.includes("→ brainstorming"), false);
  for (const bad of FORBIDDEN_V3) {
    assert.equal(
      injected.includes(bad),
      false,
      `V5 router must not mention "${bad}"`,
    );
  }

  const partCount = output.messages[0].parts.length;
  await plugin["experimental.chat.messages.transform"]({}, output);
  assert.equal(output.messages[0].parts.length, partCount);
});

test("completion gate continues branch finishing without a routine user prompt", () => {
  const text = buildRunGateReminder({ state: "COMPLETED", run_id: "done" });
  assert.match(text, /COMPLETED/);
  assert.match(text, /nexus-finishing-a-development-branch/);
  assert.match(text, /always_to_base/);
  assert.match(text, /continuation: FINISH/);
  assert.doesNotMatch(text, /please say continue/i);
});

test("fix-loop exhaustion gate blocks another reviewer dispatch", () => {
  const text = buildRunGateReminder({
    state: "REVIEWING",
    run_id: "fix-loop-stop",
    current_unit: "unit-1",
    pending_review_unit: "unit-1",
    fix_loop_attempts: { "unit-1": 3 },
    last_review_handoff: { verdict: "REQUEST_CHANGES", unit_or_task: "unit-1" },
  });
  assert.match(text, /exhausted.*fix-loop budget/i);
  assert.match(text, /block_for_fix_loop/);
  assert.doesNotMatch(text, /REQUIRED_DISPATCH: reviewer/);
});

test("compaction omits run summaries without an active run", async () => {
  const worktree = tempDir("nexus-plugin-idle-");
  writeJson(path.join(worktree, ".opencode", "runs", "done", "state.json"), {
    run_id: "done",
    state: "COMPLETED",
    updated_at: "2026-07-30T12:00:00.000Z",
  });

  const plugin = await NexusPlugin({ worktree });
  const output = { context: [] };
  await plugin["experimental.session.compacting"](
    { agent: "orchestrator", sessionID: "idle-session" },
    output,
  );
  assert.deepEqual(output.context, []);
});

test("compaction adds only compact active-run context and artifact pointers", async () => {
  const worktree = tempDir("nexus-plugin-active-");
  fs.mkdirSync(path.join(worktree, ".opencode", "plans"), { recursive: true });
  fs.writeFileSync(
    path.join(worktree, ".opencode", "plans", "PLAN.md"),
    "## Active unit\n- [ ] Keep the run small\n",
  );
  writeJson(path.join(worktree, ".opencode", "runs", "active", "state.json"), {
    run_id: "active",
    state: "IMPLEMENTING",
    workflow: "default",
    current_unit: "provider-unit",
    transitions: [],
    updated_at: "2026-07-30T12:00:00.000Z",
  });

  const plugin = await NexusPlugin({ worktree });
  const output = {};
  await plugin["experimental.session.compacting"](
    { agent: "orchestrator", sessionID: "active-session" },
    output,
  );
  assert.equal(output.context.length, 1);
  assert.match(output.context[0], /Nexus Run State/);
  assert.match(output.context[0], /Active Artifact Pointers/);
  assert.match(output.context[0], /\.opencode\/plans\/PLAN\.md/);
  assert.match(output.context[0], /Keep the run small/);
  assert.match(output.context[0], /nexus impact/);
  assert.equal(output.context[0].includes("graphify"), false);
  assert.equal(output.context[0].includes("nexus blast"), false);
  assert.equal(output.context[0].includes("nexus classify"), false);
});

test("compaction omits stale Context.md that conflicts with durable run state", async () => {
  const worktree = tempDir("nexus-plugin-stale-context-");
  fs.mkdirSync(path.join(worktree, ".opencode"), { recursive: true });
  fs.writeFileSync(
    path.join(worktree, ".opencode", "CONTEXT.md"),
    [
      "# Nexus Context",
      "- Active run: obsolete-run",
      "- Current phase: PLANNED → obsolete unit",
    ].join("\n"),
  );
  writeJson(path.join(worktree, ".opencode", "runs", "active", "state.json"), {
    run_id: "active",
    state: "IMPLEMENTING",
    workflow: "default",
    current_unit: "unit-5",
    updated_at: "2026-07-30T12:00:00.000Z",
  });

  const plugin = await NexusPlugin({ worktree });
  const output = {};
  await plugin["experimental.session.compacting"](
    { agent: "orchestrator", sessionID: "stale-session" },
    output,
  );

  assert.equal(output.context.length, 1);
  assert.match(output.context[0], /Nexus Context Status/);
  assert.match(output.context[0], /CONTEXT\.md omitted/);
  assert.match(output.context[0], /declares run obsolete-run/);
  assert.equal(output.context[0].includes("obsolete unit"), false);
  assert.match(output.context[0], /run_id: active/);
  assert.match(output.context[0], /state: IMPLEMENTING/);
});

test("chat transform injects delegation gate when no active run", async () => {
  const worktree = tempDir("nexus-plugin-gate-");
  const plugin = await NexusPlugin({ worktree });
  const output = {
    messages: [
      {
        info: { role: "user", agent: "orchestrator", sessionID: "gate-session" },
        parts: [{ type: "text", text: "implement feature" }],
      },
    ],
  };
  await plugin["experimental.chat.messages.transform"]({}, output);
  const injected = output.messages[0].parts.map((p) => p.text || "").join("\n");
  assert.match(injected, /NEXUS_DELEGATION_GATE/);
  assert.match(injected, /No active Nexus run/);
  assert.match(injected, /nexus project-init/);
  assert.match(injected, /Nexus Next Action/);
  assert.match(injected, /action: init_run/);
});

test("chat transform injects IMPLEMENTING dispatch gate", async () => {
  const worktree = tempDir("nexus-plugin-impl-gate-");
  writeJson(path.join(worktree, ".opencode", "runs", "active", "state.json"), {
    run_id: "active",
    state: "IMPLEMENTING",
    workflow: "default",
    updated_at: "2026-07-30T12:00:00.000Z",
  });
  const plugin = await NexusPlugin({ worktree });
  const output = {
    messages: [
      {
        info: { role: "user", agent: "orchestrator", sessionID: "impl-session" },
        parts: [{ type: "text", text: "continue" }],
      },
    ],
  };
  await plugin["experimental.chat.messages.transform"]({}, output);
  const injected = output.messages[0].parts.map((p) => p.text || "").join("\n");
  assert.match(injected, /IMPLEMENTING/);
  assert.match(injected, /Dispatch implementer/);
  assert.match(injected, /Nexus Next Action/);
  assert.match(injected, /REQUIRED_DISPATCH: implementer/);
});

test("plugin prefers the active-run pointer over a newer non-terminal run", async () => {
  const worktree = tempDir("nexus-plugin-active-ptr-");
  writeJson(path.join(worktree, ".opencode", "runs", "older", "state.json"), {
    run_id: "older",
    state: "IMPLEMENTING",
    workflow: "default",
    updated_at: "2026-07-30T10:00:00.000Z",
  });
  writeJson(path.join(worktree, ".opencode", "runs", "newer", "state.json"), {
    run_id: "newer",
    state: "BRAINSTORMING",
    workflow: "default",
    updated_at: "2026-07-30T12:00:00.000Z",
  });
  fs.writeFileSync(path.join(worktree, ".opencode", "active-run"), "older\n");

  const plugin = await NexusPlugin({ worktree });
  const output = {
    messages: [
      {
        info: { role: "user", agent: "orchestrator", sessionID: "ptr-session" },
        parts: [{ type: "text", text: "continue" }],
      },
    ],
  };
  await plugin["experimental.chat.messages.transform"]({}, output);
  const injected = output.messages[0].parts.map((p) => p.text || "").join("\n");
  assert.match(injected, /IMPLEMENTING/);
  assert.match(injected, /run_id: older/);
  assert.match(injected, /REQUIRED_DISPATCH: implementer/);
});

test("compaction includes delegation gate for active run", async () => {
  const worktree = tempDir("nexus-plugin-compact-gate-");
  writeJson(path.join(worktree, ".opencode", "runs", "active", "state.json"), {
    run_id: "active",
    state: "TASK_IMPACT_READY",
    workflow: "default",
    updated_at: "2026-07-30T12:00:00.000Z",
  });
  const plugin = await NexusPlugin({ worktree });
  const output = {};
  await plugin["experimental.session.compacting"](
    { agent: "orchestrator", sessionID: "compact-gate-session" },
    output,
  );
  assert.equal(output.context.length, 1);
  assert.match(output.context[0], /Complete workflow gates/);
  assert.match(output.context[0], /Nexus Next Action/);
  assert.match(
    output.context[0],
    /REQUIRED_DISPATCH: implementer|transition_then_dispatch/,
  );
});

test("plugin module provides default export and does not leak helper functions", async () => {
  const module = await import("../../.opencode/plugins/nexus.js");
  assert.equal(typeof module.default, "function", "plugin must have a default export function");
  assert.equal(module.default, module.NexusPlugin, "default export must equal NexusPlugin");
  const namedExports = Object.keys(module);
  assert.deepEqual(
    namedExports.sort(),
    ["NexusPlugin", "default"].sort(),
    "plugin module should only export plugin initializer to avoid loader calling helper functions",
  );
});

test("agent permissions place catch-all '*' before specific rules", () => {
  const agentsDir = path.resolve(import.meta.dirname, "../../agents");
  const files = fs.readdirSync(agentsDir).filter((f) => f.endsWith(".md"));
  assert.ok(files.length >= 3);

  for (const file of files) {
    const content = fs.readFileSync(path.join(agentsDir, file), "utf8");
    const lines = content.split(/\r?\n/);
    let inEdit = false;
    let editKeys = [];

    for (const line of lines) {
      if (line.startsWith("---") && inEdit) break;
      if (/^\s*edit:\s*$/.test(line)) {
        inEdit = true;
        continue;
      }
      if (inEdit) {
        if (/^\s{2}[a-z_]+:/i.test(line) && !line.startsWith("    ")) {
          inEdit = false;
          continue;
        }
        const m = line.match(/^\s{4}"?([^":]+)"?\s*:/);
        if (m) editKeys.push(m[1]);
      }
    }

    if (editKeys.length > 1) {
      assert.equal(
        editKeys[0],
        "*",
        `Agent ${file} edit permissions must define catch-all '*' first so specific rules take precedence`,
      );
    }
  }
});

test("Nexus runtime is inert for non-orchestrator primary agents", async () => {
  const worktree = tempDir("nexus-plugin-agent-gate-");
  writeJson(path.join(worktree, ".opencode", "runs", "active", "state.json"), {
    run_id: "active",
    state: "IMPLEMENTING",
    workflow: "default",
    updated_at: "2026-07-30T12:00:00.000Z",
  });

  for (const agent of ["Build", "Plan", "custom", "unknown", "implementer", "reviewer", "plan-advisor"]) {
    const plugin = await NexusPlugin({ worktree });
    const output = {
      messages: [
        {
          info: { role: "user", agent, sessionID: `session-${agent}` },
          parts: [{ type: "text", text: "please continue" }],
        },
      ],
    };
    await plugin["experimental.chat.messages.transform"]({}, output);
    const text = output.messages.flatMap((message) => message.parts || [])
      .map((part) => part.text || "")
      .join("\n");
    assert.equal(text.includes("NEXUS_ROUTER_V5"), false, agent);
    assert.equal(text.includes("NEXUS_DELEGATION_GATE"), false, agent);

    const compacted = {};
    await plugin["experimental.session.compacting"](
      { sessionID: `session-${agent}` },
      compacted,
    );
    assert.equal(compacted.context, undefined, agent);
  }
});

test("switching away from orchestrator removes only Nexus-owned sections", async () => {
  const worktree = tempDir("nexus-plugin-switch-");
  const plugin = await NexusPlugin({ worktree });
  const output = {
    messages: [
      {
        info: { role: "user", agent: "orchestrator", sessionID: "switch-session" },
        parts: [{ type: "text", text: "first" }],
      },
    ],
  };

  await plugin["experimental.chat.messages.transform"]({}, output);
  assert.match(output.messages[0].parts.map((part) => part.text || "").join("\n"), /NEXUS_ROUTER_V5/);

  output.messages.push({
    info: { role: "user", agent: "Build", sessionID: "switch-session" },
    parts: [
      { type: "text", text: "I wrote NEXUS_ROUTER_V5 as ordinary text." },
      { type: "text", text: "NEXUS_ROUTER_V5\nPlease explain this marker." },
    ],
  });
  await plugin["experimental.chat.messages.transform"]({}, output);

  const afterBuild = output.messages.flatMap((message) => message.parts || []);
  assert.equal(afterBuild.some((part) => part.text?.includes("NEXUS_DELEGATION_GATE")), false);
  assert.equal(
    afterBuild.some((part) => part.text === "I wrote NEXUS_ROUTER_V5 as ordinary text."),
    true,
  );
  assert.ok(afterBuild.some((part) => part.text === "NEXUS_ROUTER_V5\nPlease explain this marker."));

  output.messages.push({
    info: { role: "user", agent: "orchestrator", sessionID: "switch-session" },
    parts: [{ type: "text", text: "resume" }],
  });
  await plugin["experimental.chat.messages.transform"]({}, output);
  const resumed = output.messages.at(-1).parts.map((part) => part.text || "").join("\n");
  assert.match(resumed, /NEXUS_ROUTER_V5/);
});

test("read tools skip run-state lookup and fallback reads each run once", async (t) => {
  const worktree = tempDir("nexus-archived-runs-");
  t.after(() => fs.rmSync(worktree, { recursive: true, force: true }));
  const plugin = await NexusPlugin({ worktree });
  writeRunState(worktree, createEmptyRunState("old", { state: "COMPLETED" }));
  writeRunState(worktree, createEmptyRunState("current"));
  fs.unlinkSync(path.join(worktree, ".opencode", "active-run"));

  const stateReads = [];
  const read = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (file, ...args) => {
    if (typeof file === "string" && file.endsWith(path.sep + "state.json")) {
      stateReads.push(path.basename(path.dirname(file)));
    }
    return read(file, ...args);
  });
  await plugin["tool.execute.before"](
    { tool: "read", sessionID: "ordinary-session", agent: "build" },
    { args: { filePath: "app.js" } },
  );
  assert.deepEqual(stateReads, []);
  assert.equal(latestActiveRunState(worktree)?.run_id, "current");
  assert.deepEqual(stateReads.sort(), ["current", "old"]);
});

test("implementer blocks destructive git cleanup of user work", () => {
  const implementer = fs.readFileSync(
    path.resolve(import.meta.dirname, "../../agents/implementer.md"),
    "utf8",
  );
  const bash = implementer.match(/\n  bash:\n((?:    .*\n)+)/)?.[1] || "";
  assert.match(bash, /^    "\*": allow/m);
  for (const command of [
    "git restore*",
    "git reset*",
    "git checkout*",
    "git clean*",
    "git switch*",
  ]) {
    assert.ok(bash.includes(`"${command}": deny`), `missing deny rule for ${command}`);
  }
  assert.match(implementer, /Treat every pre-existing modified or untracked file as user-owned/);
  assert.match(implementer, /critical side effect without a bound user approval/);
});

test("orchestrator can finish the default local branch but keeps critical side effects gated", () => {
  const orchestrator = fs.readFileSync(
    path.resolve(import.meta.dirname, "../../agents/orchestrator.md"),
    "utf8",
  );
  const bash = orchestrator.match(/\n  bash:\n((?:    .*\n)+)/)?.[1] || "";
  for (const command of [
    "git symbolic-ref HEAD",
    "git checkout *",
    "git checkout -b *",
    "git merge*",
    "bash scripts/nexus-branch-cleanup.sh*",
  ]) {
    assert.match(bash, new RegExp(`"${command.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}": allow`));
  }
  for (const command of [
    "git push*",
    "git reset*",
    "git clean*",
    "bash scripts/nexus-branch-cleanup.sh*--force-discard*",
  ]) {
    assert.match(bash, new RegExp(`"${command.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}": ask`));
  }
  for (const command of ["git checkout*", "git checkout * ?*", "git checkout -*", "git checkout -b * ?*"]) {
    assert.match(bash, new RegExp(`"${command.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}": deny`));
  }
  assert.match(orchestrator, /routine local merge[\s\S]*guarded cleanup are automatic/i);
  assert.match(orchestrator, /push\/PR publication/);
});

test("plan-advisor Bash permissions fail closed to read-only inspection", () => {
  const agentsDir = path.resolve(import.meta.dirname, "../../agents");
  const advisor = fs.readFileSync(path.join(agentsDir, "plan-advisor.md"), "utf8");
  const bash = advisor.match(/\n  bash:\n((?:    .*\n)+)/)?.[1] || "";
  assert.match(bash, /^    "\*": deny/m);
  for (const command of [
    "git status",
    "git diff",
    "git log",
    "git show",
    "git rev-parse",
    "rg",
  ]) {
    assert.match(bash, new RegExp(`"${command}[^\"]*": allow`));
  }
  for (const file of ["reviewer.md", "orchestrator.md"]) {
    const content = fs.readFileSync(path.join(agentsDir, file), "utf8");
    const block = content.match(/\n  bash:\n((?:    .*\n)+)/)?.[1] || "";
    assert.match(block, /^    "\*": deny/m, `${file} Bash must fail closed`);
  }
});
test("OpenCode permission requests receive a one-time reply only for a current direct edit", async (t) => {
  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-direct-permission-"));
  t.after(() => fs.rmSync(worktree, { recursive: true, force: true }));
  const replies = [];
  const plugin = await NexusPlugin({ worktree, client: {
    postSessionIdPermissionsPermissionId: async (reply) => replies.push(reply),
  } });
  let state = writeRunState(worktree, createEmptyRunState("direct", {
    state: "IMPLEMENTING", fast_path: { mode: "direct", enabled: true },
    allowed_files: ["src/app.js"],
  }));
  const edit = (callID, filePath) => plugin["tool.execute.before"](
    { tool: "edit", agent: "orchestrator", sessionID: "session", callID },
    { args: { filePath } },
  );
  const ask = (callID, file, sessionID = "session") => plugin.event({ event: {
    type: "permission.asked",
    properties: { permission: "edit", id: "request", sessionID, tool: { callID }, patterns: [file] },
  } });

  await edit("authorized", "src/app.js");
  await ask("different-call", "src/app.js");
  await ask("authorized", "src/app.js", "other-session");
  await ask("authorized", "src/other.js");
  assert.deepEqual(replies, []);
  await ask("authorized", "src/app.js");
  await ask("authorized", "src/app.js");
  assert.deepEqual(replies, [{
    path: { id: "session", permissionID: "request" },
    query: { directory: worktree },
    body: { response: "once" },
  }]);

  await edit("out-of-scope", "src/other.js");
  await ask("out-of-scope", "src/other.js");
  await edit("stale", "src/app.js");
  state = writeRunState(worktree, { ...state, state: "VERIFYING" });
  await ask("stale", "src/app.js");
  await edit("wrong-phase", "src/app.js");
  await ask("wrong-phase", "src/app.js");
  assert.equal(replies.length, 1);
});

test("a Task timeout follows its dispatch across changes to the worktree's active run", async (t) => {
  const worktree = tempDir("nexus-task-dispatch-");
  t.after(() => fs.rmSync(worktree, { recursive: true, force: true }));
  const callbacks = [];
  t.mock.method(globalThis, "setTimeout", (callback) => { callbacks.push(callback); return 1; });
  const aborted = [];
  const plugin = await NexusPlugin({ worktree, client: { session: {
    abort: async ({ path }) => aborted.push(path.id),
  } } });
  const first = writeRunState(worktree, createEmptyRunState("first", {
    state: "IMPLEMENTING", current_unit: "unit-2",
  }));
  await plugin["tool.execute.before"](
    { tool: "task", sessionID: "parent", callID: "task-call", agent: "orchestrator" },
    { args: { subagent_type: "implementer", task_id: "child" } },
  );
  await plugin.event({ event: {
    type: "message.part.updated",
    properties: { part: {
      type: "tool", tool: "task", sessionID: "parent", callID: "task-call",
      state: { status: "running", metadata: { sessionId: "child" } },
    } },
  } });
  writeRunState(worktree, createEmptyRunState("second"));
  assert.equal(callbacks.length, 1);
  callbacks[0]();
  const record = readSubagentTimeouts(worktree, "first", "unit-2").implementer;
  assert.equal(record?.call_id, "task-call");
  assert.equal(record?.dispatch_revision, first._revision);
  assert.deepEqual(readSubagentTimeouts(worktree, "second"), {});
  await Promise.resolve();
  assert.deepEqual(aborted, ["child"]);
  await plugin.dispose();
});
