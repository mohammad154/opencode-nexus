import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import {
  buildRunGateReminder,
  shouldInjectControlPlaneLoop,
} from "../../scripts/lib/run-gate.js";
import { latestActiveRunState } from "../../scripts/lib/migrate-artifacts.js";
import { validateContainedPath } from "../../scripts/lib/filesystem-boundary.js";
import {
  assessOrchestratorEdit,
  assessToolEdit,
  assessUnknownAgentEdit,
  collectEditTargets,
  editToolName,
  isGuardedTool,
} from "../../scripts/lib/orchestrator-edit.js";
import { normalizeAllowedFiles, outOfScopePaths } from "../../scripts/lib/direct-scope.js";
import {
  commandForOrchestratorAsk,
  presentedBashPrompts,
} from "../../scripts/lib/orchestrator-bash.js";
import { agentPermission } from "../../scripts/lib/permission-match.js";
import { isDirectFastPath } from "../../scripts/lib/fast-path.js";
import { readInstalledModels as readModelLayers } from "../../scripts/lib/installed-models.js";
import {
  abortSubagentSession,
  createSubagentWatchdog,
  loadRoleBudgets,
  recordSubagentTimeout,
} from "../../scripts/lib/subagent-budget.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const skillsDir = path.resolve(__dirname, "../../skills");
const defaultModelsFile = path.resolve(__dirname, "../../config/default-models.json");
const orchestratorAgentFile = path.resolve(__dirname, "../../agents/orchestrator.md");

let cachedOrchestratorBashRules;

function orchestratorBashRules() {
  if (!cachedOrchestratorBashRules) {
    cachedOrchestratorBashRules = agentPermission(
      fs.readFileSync(orchestratorAgentFile, "utf8"),
    ).bash || {};
  }
  return cachedOrchestratorBashRules;
}

function readInstalledModels() {
  return readModelLayers({ defaultFile: defaultModelsFile });
}

const BOOTSTRAP_MARKER = "NEXUS_ROUTER_V5";
const GATE_MARKER = "NEXUS_DELEGATION_GATE";
const nexusParts = new WeakMap();
const KNOWLEDGE_RELEVANT_STATES = new Set([
  "BRAINSTORMING",
  "WAITING_FOR_USER",
  "PLANNED",
  "TASK_IMPACT_READY",
  "IMPLEMENTING",
  "VERIFYING",
  "REVIEWING",
  "FINAL_REVIEWING",
  "FINAL_VERIFYING",
  "BLOCKED",
]);

function buildCompactRouter() {
  return [
    "<EXTREMELY_IMPORTANT>",
    BOOTSTRAP_MARKER,
    "Nexus workflow protocol v5 installed (npm 4.x release line). Load detailed instructions with the native skill tool only when needed.",
    "Route: start → nexus-using-nexus; clarify → nexus-brainstorming; plan → nexus-writing-plans; advisor → plan-advisor; check → PLANNED; pre-impact → nexus-impact-analysis; units → nexus-orchestrating; branches → nexus-using-feature-branches; finish → nexus-finishing-a-development-branch; blocked → nexus-reconcile.",
    "Autonomy: after plan confirmation, continue safe commands and Task-dispatches in the same turn; ask only for plan choices or critical/external actions.",
    "Invariants: (1) direct = five-line plan, no PLAN.md/advisor/branch/child agents (2) fresh pre-impact before standard implementer (3) standard reviewer APPROVED; direct self-reviews after 2nd failure or HIGH risk.",
    "State: active-run/state.json, not CONTEXT.md. Never reset/clean/delete files or read Nexus internals — use `nexus run handoff-template --role <role>` if a schema fails.",
    "Commands: nexus project-init | nexus advance | nexus next | nexus run ... | nexus impact ... | nexus estimate ...",
    "Standard (default): drive gates with `nexus advance` (`implementer` codes+tests, `reviewer` runs black-box QA). Direct (`fast_path.mode=direct`, ignoring state `execution_mode`): sole agent — edit, run checks, `VERIFYING` → `nexus verify` → `FINAL_VERIFYING` → `COMPLETED` (if `REVIEWING`, pass `{\"self_review\":\"...\"}`). Prototype big tasks via scripts instead of long mental reasoning.",
    "Roster: orchestrator/implementer/reviewer (standard); plan-advisor (planning only).",
    "Lifecycle: CREATED → BRAINSTORMING ↔ WAITING_FOR_USER → PLANNED → TASK_IMPACT_READY → IMPLEMENTING → VERIFYING → REVIEWING → FINAL_REVIEWING → FINAL_VERIFYING → COMPLETED.",
    "</EXTREMELY_IMPORTANT>",
  ].join("\n");
}

function getBootstrapText() {
  return buildCompactRouter();
}

function safeRuntimeFile(worktree, relativePath) {
  const root = path.resolve(worktree);
  const candidate = path.resolve(root, relativePath);
  const boundary = validateContainedPath(root, candidate, {
    allowMissing: true,
    rejectSymlinks: true,
  });
  return boundary.ok ? candidate : null;
}

function readContextFile(worktree, runState = null) {
  const contextPath = safeRuntimeFile(
    worktree,
    path.join(".opencode", "CONTEXT.md"),
  );
  if (!contextPath) return { text: null, warning: null };
  if (!fs.existsSync(contextPath)) return { text: null, warning: null };
  const data = fs.readFileSync(contextPath, "utf8").trim();
  if (data.length === 0) return { text: null, warning: null };

  // CONTEXT.md is an optional, human-maintained note. It is commonly read by
  // OpenCode as a system reminder, so never carry a declared stale phase/run
  // across compaction when durable state disagrees.
  const declaredRun = data.match(/^- Active run:\s*([^\s(]+)/m)?.[1];
  if (declaredRun && runState?.run_id && declaredRun !== runState.run_id) {
    return {
      text: null,
      warning:
        `CONTEXT.md omitted: it declares run ${declaredRun}, but durable state declares ${runState.run_id}.`,
    };
  }

  const declaredPhase = data.match(/^- Current phase:\s*([A-Z_]+)/m)?.[1];
  if (declaredPhase && runState?.state && declaredPhase !== runState.state) {
    return {
      text: null,
      warning:
        `CONTEXT.md omitted: it declares phase ${declaredPhase}, but durable state declares ${runState.state}.`,
    };
  }

  return { text: data, warning: null };
}

function readPlanFile(worktree) {
  const planPath = safeRuntimeFile(
    worktree,
    path.join(".opencode", "plans", "PLAN.md"),
  );
  if (!planPath) return null;
  if (!fs.existsSync(planPath)) return null;
  return fs.readFileSync(planPath, "utf8").trim();
}

function readRunStateSummary(worktree) {
  const best = latestActiveRunState(worktree);
  if (!best) return null;
  try {
    const lines = [
      "## Nexus Run State",
      `- run_id: ${best.run_id}`,
      `- state: ${best.state}`,
      `- workflow: ${best.workflow || "default"}`,
      `- current_unit: ${best.current_unit || "n/a"}`,
      `- transitions: ${(best.transitions || []).length}`,
    ];
    if (best.verification?.status || best.verification_status) {
      lines.push(
        `- verification: ${(best.verification?.phase || "n/a")} / ${best.verification?.status || best.verification_status}`,
      );
      if (best.verification?.current_step != null && best.verification?.total_steps != null) {
        lines.push(
          `- verification_progress: ${best.verification.current_step}/${best.verification.total_steps}`,
        );
      }
    }
    return { text: lines.join("\n"), state: best };
  } catch {
    return null;
  }
}

function readReconcileSummary(worktree) {
  const reconcileDir = safeRuntimeFile(
    worktree,
    path.join(".opencode", "reconcile"),
  );
  if (!reconcileDir) return null;
  try {
    if (!fs.existsSync(reconcileDir)) return null;
    const files = fs
      .readdirSync(reconcileDir)
      .filter((f) => f.startsWith("reconcile-") && f.endsWith(".md"))
      .sort()
      .reverse();
    if (files.length === 0) return null;
    const latest = safeRuntimeFile(
      worktree,
      path.join(".opencode", "reconcile", files[0]),
    );
    if (!latest) return null;
    const txt = fs.readFileSync(latest, "utf8").trim();
    return "## Nexus Last Reconcile\n" + txt.slice(0, 600);
  } catch {
    return null;
  }
}

function summarizePlan(planText) {
  const lines = planText.split("\n").map((line) => line.trim());
  const bullets = [];
  for (const line of lines) {
    if (
      line.startsWith("- [ ]") ||
      line.startsWith("- [x]") ||
      line.startsWith("## ") ||
      line.startsWith("> Generated") ||
      line.startsWith("> Drift") ||
      line.startsWith("Effort:")
    ) {
      bullets.push(line);
    }
    if (bullets.length >= 8) break;
  }
  return bullets.length > 0 ? bullets.join("\n") : planText.slice(0, 800);
}

function buildGateInjection(worktree) {
  const activeRun = readRunStateSummary(worktree);
  const runState = activeRun?.state ?? null;
  if (runState && !shouldInjectControlPlaneLoop(runState)) return null;
  const gate = buildRunGateReminder(runState, { worktree });
  if (!gate) return null;
  return `<EXTREMELY_IMPORTANT>\n${GATE_MARKER}\n${gate}\n</EXTREMELY_IMPORTANT>`;
}

function findLatestUserMessage(messages) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.info?.role === "user") return messages[i];
  }
  return null;
}

function readDeclaredAgent(value) {
  return typeof value === "string" ? value : null;
}

function findExplicitAgent(input) {
  const candidates = [
    input?.agent,
    input?.primaryAgent,
    input?.message?.agent,
    input?.message?.info?.agent,
  ].filter((value) => value !== undefined);
  if (candidates.length === 0) return null;

  const declared = candidates.map(readDeclaredAgent);
  if (declared.some((value) => value === null)) return null;
  return declared.every((value) => value === declared[0]) ? declared[0] : null;
}

function resolveChatAgent(input, messages) {
  const latest = findLatestUserMessage(messages);
  const messageAgent = latest?.info?.agent;
  if (messageAgent !== undefined) {
    const declared = readDeclaredAgent(messageAgent);
    const explicit = findExplicitAgent(input);
    if (explicit !== null && explicit !== declared) return null;
    return declared;
  }
  return findExplicitAgent(input);
}

function resolveSessionId(input, messages) {
  const latest = findLatestUserMessage(messages);
  return (
    (typeof input?.sessionID === "string" && input.sessionID) ||
    (typeof latest?.info?.sessionID === "string" && latest.info.sessionID) ||
    null
  );
}

function resolveCompactionAgent(input, sessionAgents) {
  const direct = findExplicitAgent(input);
  const sessionID = typeof input?.sessionID === "string" ? input.sessionID : null;
  const remembered = sessionID && sessionAgents.has(sessionID)
    ? sessionAgents.get(sessionID)
    : undefined;
  if (direct !== null && remembered !== undefined && direct !== remembered) {
    return null;
  }
  return direct !== null ? direct : (remembered ?? null);
}

function sanitizeNexusParts(messages) {
  for (const message of messages || []) {
    if (!Array.isArray(message?.parts)) continue;
    message.parts = message.parts.filter((part) => !nexusParts.has(part));
  }
}

function injectTextPart(
  message,
  text,
  { marker, replace = false, position = "start" } = {},
) {
  if (!message.parts) message.parts = [];
  const existing = message.parts.find((part) => nexusParts.get(part) === marker);
  if (existing) {
    if (replace) existing.text = text;
    return;
  }
  const part = { type: "text", text };
  nexusParts.set(part, marker);
  if (position === "end") message.parts.push(part);
  else message.parts.unshift(part);
}

export const NexusPlugin = async ({ worktree, directory = worktree, client } = {}) => {
  const homeDir = os.homedir();
  const sessionAgents = new Map();
  const directEdits = new Map();
  const directBashes = new Map();
  const editKey = (sessionID, callID) => JSON.stringify([sessionID, callID]);
  const replyPermission = client?.postSessionIdPermissionsPermissionId;
  const watchdog = createSubagentWatchdog({
    budgets: loadRoleBudgets(readInstalledModels()),
    abortChild: (sessionID) => abortSubagentSession(client, sessionID),
    onTimeout(event) {
      recordSubagentTimeout(worktree, event);
    },
  });
  const configDir =
    process.env.OPENCODE_CONFIG_DIR ||
    path.join(homeDir, ".config", "opencode");

  return {
    dispose: async () => watchdog.dispose(),
    config: async (config) => {
      config.skills = config.skills || {};
      config.skills.paths = config.skills.paths || [];
      if (!config.skills.paths.includes(skillsDir)) {
        config.skills.paths.push(skillsDir);
      }
      config.nexus = config.nexus || {};
      config.nexus.configDir = configDir;
      config.permission = typeof config.permission === "string"
        ? { "*": config.permission } : config.permission || {};
      const currentExternal = config.permission.external_directory;
      const external = typeof currentExternal === "string" ? { "*": currentExternal } : currentExternal || {};
      const packageGlob = "**/@mohammad154/opencode-nexus/**";
      if (!external[packageGlob]) external[packageGlob] = "allow";
      const schemaGlob = "**/@mohammad154/opencode-nexus/schemas/*";
      if (!external[schemaGlob]) external[schemaGlob] = "allow";
      const cacheGlob = "**/.cache/opencode/packages/@mohammad154/**";
      if (!external[cacheGlob]) external[cacheGlob] = "allow";
      config.permission.external_directory = external;
    },

    "tool.execute.before": async (input, output) => {
      const sessionID = input?.sessionID || input?.sessionId || null;
      const agent = sessionAgents.get(sessionID) || input?.agent || null;
      const tool = editToolName(input);
      const args = output?.args || input?.args || {};
      if (sessionID && agent) sessionAgents.set(sessionID, agent);
      if (!worktree || !isGuardedTool(tool)) return;
      const runState = latestActiveRunState(worktree);
      const decision =
        assessUnknownAgentEdit({ agent, tool, runState }) ||
        assessToolEdit({
          agent,
          worktree,
          directory,
          input,
          args,
          runState,
        });
      if (decision && decision.ok === false) {
        throw new Error(decision.reason || "Nexus blocked this edit");
      }
      if (tool === "task" && agent === "orchestrator" && runState?.run_id) {
        watchdog.before(input, output, {
          run_id: runState.run_id,
          unit: runState.current_unit || "unit-1",
          dispatch_revision: runState._revision,
        });
      }
      if (
        typeof replyPermission === "function" &&
        decision?.reason === "direct-edit" && runState?.state === "IMPLEMENTING" &&
        sessionID && input.callID && ["edit", "write", "apply_patch"].includes(tool)
      ) {
        const allowed = normalizeAllowedFiles(runState.allowed_files, worktree);
        const files = collectEditTargets(args).map(({ filePath }) => path.resolve(directory, filePath));
        const paths = files.map((file) => path.relative(worktree, file).split(path.sep).join("/"));
        if (!outOfScopePaths(paths, allowed).length && files.every((file) =>
          validateContainedPath(worktree, file, { rejectSymlinks: true }).ok
        )) {
          directEdits.set(editKey(sessionID, input.callID), {
            runId: runState.run_id, revision: runState._revision, paths,
          });
        }
      }
      if (
        typeof replyPermission === "function" &&
        decision?.reason === "direct-bash" &&
        isDirectFastPath(runState) &&
        (runState?.state === "IMPLEMENTING" || runState?.state === "VERIFYING") &&
        sessionID &&
        input.callID &&
        (tool === "bash" || tool === "shell")
      ) {
        const cmdText = String(args?.command || args?.cmd || "");
        if (cmdText) {
          directBashes.set(editKey(sessionID, input.callID), {
            runId: runState.run_id,
            revision: runState._revision,
            command: cmdText,
          });
        }
      }
      // OpenCode 1.19 does not call the permission.ask hook. The bash tool
      // prompts after this hook when the command text matches an ask rule.
      // Deny still throws. Ask is handed to that prompt, rewritten only when
      // the static rules would otherwise allow it (a path checkout).
      if (decision && decision.action === "ask") {
        const args = output?.args;
        const key = typeof args?.command === "string"
          ? "command"
          : typeof args?.cmd === "string"
            ? "cmd"
            : null;
        const rules = orchestratorBashRules();
        const presented = key
          ? commandForOrchestratorAsk(args[key], { worktree, rules })
          : "";
        if (!key || !presentedBashPrompts(presented, rules)) {
          throw new Error(
            "Nexus blocked this command because OpenCode would not show a permission prompt for it.",
          );
        }
        args[key] = presented;
      }
    },

    "tool.execute.after": async (input, output) => {
      const parent = input?.sessionID || input?.sessionId || null;
      directEdits.delete(editKey(parent, input?.callID));
      directBashes.delete(editKey(parent, input?.callID));
      if (input?.tool !== "task") return;
      const meta = output?.metadata;
      if (meta?.background === true) {
        watchdog.noteChildSession(parent, meta.sessionID || meta.sessionId, input.callID);
      }
      watchdog.after(input, { background: meta?.background === true });
    },

    "permission.ask": async (input, output) => {
      const kind = input?.permission || input?.type;
      if (kind !== "edit") return;
      const sessionID = input?.sessionID || input?.sessionId || null;
      const agent = sessionAgents.get(sessionID) || input?.agent || null;
      if (!output) return;
      const runState = worktree ? latestActiveRunState(worktree) : null;
      if (assessUnknownAgentEdit({ agent, tool: kind, runState })) {
        output.status = "deny";
        return;
      }
      if (agent !== "orchestrator") return;
      const pattern = input?.pattern || input?.patterns?.[0] || null;
      const decision = assessOrchestratorEdit({
        worktree,
        filePath: pattern,
        args: {},
        runState,
      });
      if (!decision.ok) output.status = "deny";
    },

    event: async (input) => {
      const properties = input?.event?.properties || input?.properties || {};
      if (input?.event?.type === "permission.asked" && properties.permission === "edit") {
        const { sessionID, id, tool, patterns } = properties;
        const key = editKey(sessionID, tool?.callID);
        const edit = directEdits.get(key);
        if (
          edit && id && Array.isArray(patterns) && patterns.length &&
          patterns.every((file) => typeof file === "string" && edit.paths.includes(file.split(path.sep).join("/"))) &&
          sessionAgents.get(sessionID) === "orchestrator"
        ) {
          directEdits.delete(key);
          const run = latestActiveRunState(worktree);
          if (run?.state === "IMPLEMENTING" && isDirectFastPath(run) &&
              run.run_id === edit.runId && run._revision === edit.revision) {
            try {
              await replyPermission.call(client, {
                path: { id: sessionID, permissionID: id },
                query: { directory },
                body: { response: "once" },
              });
            } catch {
              // The host keeps its normal prompt if the request cannot be settled.
            }
          }
        }
        return;
      }
      if (input?.event?.type === "permission.asked" && properties.permission === "bash") {
        const { sessionID, id, tool } = properties;
        const key = editKey(sessionID, tool?.callID);
        const bashEntry = directBashes.get(key);
        if (bashEntry && id && sessionAgents.get(sessionID) === "orchestrator") {
          directBashes.delete(key);
          const run = latestActiveRunState(worktree);
          if (
            (run?.state === "IMPLEMENTING" || run?.state === "VERIFYING") &&
            isDirectFastPath(run) &&
            run.run_id === bashEntry.runId &&
            run._revision === bashEntry.revision
          ) {
            try {
              await replyPermission.call(client, {
                path: { id: sessionID, permissionID: id },
                query: { directory },
                body: { response: "once" },
              });
            } catch {
              // The host keeps its normal prompt if the request cannot be settled.
            }
          }
        }
        return;
      }
      const eventType = input?.event?.type;
      if (eventType === "session.idle" || (eventType === "session.status" && properties.status?.type === "idle")) {
        watchdog.childIdle(properties.sessionID);
        return;
      }
      const part = properties.part;
      if (eventType === "message.part.updated" && part?.type === "tool") {
        const status = part.state?.status;
        if (status === "error" || status === "completed") {
          directEdits.delete(editKey(part.sessionID, part.callID));
          directBashes.delete(editKey(part.sessionID, part.callID));
        }
        if (part.tool !== "task") return;
        for (const callID of new Set([part.callID, part.id])) {
          const meta = part.state?.metadata;
          if (status === "running" && meta) {
            watchdog.noteChildSession(part.sessionID, meta.sessionID || meta.sessionId, callID);
          } else if (status === "error") {
            watchdog.after({ sessionID: part.sessionID, callID });
          }
        }
      }
    },

    "experimental.chat.messages.transform": async (input, output) => {
      if (!output.messages || output.messages.length === 0) return;
      const agent = resolveChatAgent(input, output.messages);
      const sessionID = resolveSessionId(input, output.messages);
      if (sessionID) sessionAgents.set(sessionID, agent);

      // The plugin is deliberately inert for every agent except the exact
      // primary agent name "orchestrator". Remove only explicit Nexus-owned
      // sections when a conversation switches away from that agent; user
      // authored text remains untouched.
      if (agent !== "orchestrator") {
        sanitizeNexusParts(output.messages);
        return;
      }

      const userMessage = findLatestUserMessage(output.messages);
      if (
        !userMessage ||
        !userMessage.parts ||
        userMessage.parts.length === 0
      ) {
        return;
      }

      const bootstrap = getBootstrapText();
      const sessionHasBootstrap = output.messages.some(
        (message) =>
          Array.isArray(message?.parts) &&
          message.parts.some((part) => nexusParts.get(part) === BOOTSTRAP_MARKER),
      );

      if (bootstrap && !sessionHasBootstrap) {
        injectTextPart(userMessage, bootstrap, { marker: BOOTSTRAP_MARKER });
      }

      if (worktree) {
        const gateText = buildGateInjection(worktree);
        if (gateText) {
          injectTextPart(userMessage, gateText, {
            marker: GATE_MARKER,
            replace: true,
            position: "end",
          });
        }
      }
    },

    "experimental.session.compacting": async (input, output) => {
      if (resolveCompactionAgent(input, sessionAgents) !== "orchestrator") {
        return;
      }
      if (!worktree) return;

      const activeRun = readRunStateSummary(worktree);
      if (!activeRun) return;

      const chunks = [];
      const liveContext = readContextFile(worktree, activeRun.state);
      if (liveContext.text) {
        chunks.push("## Nexus Live Context\n" + liveContext.text.slice(0, 1200));
      } else if (liveContext.warning) {
        chunks.push("## Nexus Context Status\n- " + liveContext.warning);
      }

      chunks.push(activeRun.text);

      if (shouldInjectControlPlaneLoop(activeRun.state)) {
        const gate = buildRunGateReminder(activeRun.state, { worktree });
        if (gate) {
          chunks.push(gate);
        }
      }

      chunks.push(
        [
          "## Nexus Active Artifact Pointers",
          "- plan: .opencode/plans/PLAN.md",
          "- impact: nexus impact --json",
          "- metrics: .opencode/runs/" +
            activeRun.state.run_id +
            "/metrics.jsonl",
          "- commands: nexus next | nexus run | nexus impact | nexus estimate",
        ].join("\n"),
      );

      if (KNOWLEDGE_RELEVANT_STATES.has(activeRun.state.state)) {
        const plan = readPlanFile(worktree);
        if (plan) {
          chunks.push("## Nexus Plan Snapshot\n" + summarizePlan(plan));
        }

        const reconcile = readReconcileSummary(worktree);
        if (reconcile) {
          chunks.push(reconcile);
        }
      }

      if (chunks.length > 0) {
        output.context = output.context || [];
        output.context.push(chunks.join("\n\n"));
      }
    },
  };
};

export default NexusPlugin;
