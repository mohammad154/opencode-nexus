/**
 * Direct-mode orchestrator edits stay inside the worktree with no line cap.
 * Control-plane paths stay writable so the orchestrator can persist its own
 * state, except CLI-owned run state (`.opencode/runs`, `.opencode/active-run`):
 * direct mode trusts the mode recorded there, so only the nexus CLI may write
 * it. Protected implementer paths cannot be escaped with `..` once the path is
 * resolved. Child Task dispatches are denied in direct mode.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateContainedPath } from "./filesystem-boundary.js";
import { isDirectFastPath } from "./fast-path.js";
import { assessOrchestratorBash, splitOrchestratorBash } from "./orchestrator-bash.js";
import { agentPermission, evaluatePermissionRules } from "./permission-match.js";
import { protectedStateRoot } from "./protected-state.js";
import { normalizeSubagentRole } from "./subagent-budget.js";

const AGENTS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "agents");
const allowlistedBashRules = new Map();

function loadAgentBashRules(agent) {
  if (allowlistedBashRules.has(agent)) return allowlistedBashRules.get(agent);
  const file = path.join(AGENTS_DIR, `${agent}.md`);
  const rules = agentPermission(fs.readFileSync(file, "utf8")).bash || {};
  allowlistedBashRules.set(agent, rules);
  return rules;
}

/**
 * Reviewer and plan-advisor are read-only allowlists. Enforce them in the
 * plugin so an instance-wide OpenCode Always-allow (for example `git -c *`
 * or `git checkout *`) cannot widen those agents past their frontmatter.
 */
export function assessAllowlistedBash(command, rules) {
  const parsed = splitOrchestratorBash(command);
  if (!parsed.ok) {
    return {
      ok: false,
      action: "deny",
      reason: parsed.reason || "invalid bash command",
    };
  }

  // OpenCode permission matching is whole-command based; Always approvals
  // can accidentally allow a chained command. We prevent that by checking
  // every segment independently against the agent's allowlist.
  for (const segment of parsed.segments) {
    const action = evaluatePermissionRules(rules, segment.text);
    if (action !== "allow") {
      return {
        ok: false,
        action: "deny",
        reason: "command is outside this agent's bash allowlist",
      };
    }
  }

  return { ok: true, action: "allow" };
}

const EDIT_TOOLS = new Set([
  "edit",
  "write",
  "apply_patch",
  "multiedit",
  "strreplace",
]);

export function isGuardedTool(tool) {
  return EDIT_TOOLS.has(tool) || ["bash", "shell", "task", "call_omo_agent"].includes(tool);
}

const IMPLEMENTER_PROTECTED = [
  ".opencode/runs",
  ".opencode/config",
  ".opencode/impact",
  ".opencode/reviews",
  ".opencode/reconcile",
  ".opencode/cache",
  ".opencode/active-run",
  ".opencode/CONTEXT.md",
  ".opencode/plans",
  ".opencode/tasks",
  ".opencode/nexus.json",
];

export function editToolName(input = {}) {
  return String(input.tool || input.name || "").trim().toLowerCase();
}

export function editFilePath(args = {}) {
  return args.filePath || args.file_path || args.path || args.file || null;
}

export function editLineCount(args = {}) {
  const hasPatch =
    args.oldString != null ||
    args.old_string != null ||
    args.newString != null ||
    args.new_string != null;
  if (hasPatch) {
    const oldText = String(args.oldString ?? args.old_string ?? "");
    const newText = String(args.newString ?? args.new_string ?? "");
    const oldLines = oldText ? oldText.split(/\r?\n/).length : 0;
    const newLines = newText ? newText.split(/\r?\n/).length : 0;
    return Math.max(oldLines, newLines);
  }
  const content = String(args.content ?? args.contents ?? "");
  if (!content) return 0;
  return content.split(/\r?\n/).length;
}

function normalizeRelative(worktree, filePath) {
  const absolute = path.isAbsolute(filePath)
    ? path.resolve(filePath)
    : path.resolve(worktree, filePath);
  const relative = path.relative(path.resolve(worktree), absolute).replace(/\\/g, "/");
  return { absolute, relative };
}

function comparePath(file) {
  const normalized = String(file || "").replace(/\\/g, "/").replace(/^\.\//, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function isOrchestratorControlPath(relative) {
  const file = String(relative || "").replace(/\\/g, "/").replace(/^\.\//, "");
  const folded = process.platform === "win32" ? file.toLowerCase() : file;
  const agents = process.platform === "win32" ? "agents.md" : "AGENTS.md";
  return (
    folded === agents ||
    folded.endsWith(`/${agents}`) ||
    folded === ".opencode" ||
    folded.startsWith(".opencode/")
  );
}

const RUN_STATE_CONTROL_PATHS = [".opencode/runs", ".opencode/active-run"];

export function isRunStateControlPath(relative) {
  const file = String(relative || "").replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
  return RUN_STATE_CONTROL_PATHS.some((prefix) => file === prefix || file.startsWith(`${prefix}/`));
}

function realpathOrAncestor(absolute) {
  try {
    return fs.realpathSync.native(absolute);
  } catch {
    const parent = path.dirname(absolute);
    if (parent === absolute) return absolute;
    return path.join(realpathOrAncestor(parent), path.basename(absolute));
  }
}

function resolvesIntoRunState(worktree, absolute) {
  const root = realpathOrAncestor(path.resolve(worktree));
  return isRunStateControlPath(path.relative(root, realpathOrAncestor(absolute)));
}

export function isImplementerProtectedPath(relative) {
  const file = comparePath(relative);
  const prefixes = IMPLEMENTER_PROTECTED.map((prefix) => comparePath(prefix));
  if (file === ".opencode/handoffs" || file.startsWith(".opencode/handoffs/")) return false;
  return prefixes.some((prefix) => file === prefix || file.startsWith(`${prefix}/`));
}

function patchPaths(patchText) {
  const paths = [];
  for (const line of String(patchText || "").split(/\r?\n/)) {
    const match = line.match(/^\*\*\* (?:Add File|Update File|Delete File|Move to):\s*(.+?)\s*$/);
    if (match) paths.push(match[1].trim());
  }
  return paths;
}

function patchLineCount(patchText) {
  let count = 0;
  for (const line of String(patchText || "").split(/\r?\n/)) {
    if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("***")) continue;
    if (line.startsWith("+") || line.startsWith("-")) count += 1;
  }
  return count;
}

export function collectEditTargets(args = {}) {
  const targets = [];
  const direct = editFilePath(args);
  const edits = Array.isArray(args.edits) ? args.edits : [];
  if (edits.length > 0) {
    for (const edit of edits) {
      targets.push({
        filePath: edit?.filePath || edit?.file_path || edit?.path || direct,
        args: edit || {},
      });
    }
  }
  const patch = args.patchText || args.patch_text || args.patch || null;
  if (typeof patch === "string" && patch.trim()) {
    const paths = patchPaths(patch);
    const lines = patchLineCount(patch);
    if (paths.length === 0) targets.push({ filePath: null, args: {}, lineCount: lines });
    for (const filePath of paths) targets.push({ filePath, args: {}, lineCount: lines });
  }
  if (targets.length === 0 && (direct || args.content != null || args.contents != null || args.oldString != null || args.newString != null)) {
    targets.push({ filePath: direct, args });
  }
  return targets;
}

export function isInstalledPackageEdit(worktree, filePath) {
  if (!filePath || typeof filePath !== "string") return false;
  const absolute = path.isAbsolute(filePath) ? path.resolve(filePath) : path.resolve(worktree || "", filePath);
  const relative = worktree ? path.relative(path.resolve(worktree), absolute) : absolute;
  if (worktree && relative && !relative.startsWith("..") && !path.isAbsolute(relative)) return false;
  return absolute.replace(/\\/g, "/").includes("/@mohammad154/opencode-nexus/");
}

const IMPLEMENTER_BASH_DENY = [
  {
    pattern: /\.opencode[\\/]+runs\b/i,
    reason: "implementer bash cannot touch orchestrator-owned run state",
  },
  {
    pattern: /subagent-timeouts/i,
    reason: "implementer bash cannot touch subagent timeout records",
  },
];

export function assessImplementerBash(command, options = {}) {
  const text = String(command || "");
  for (const rule of IMPLEMENTER_BASH_DENY) {
    if (rule.pattern.test(text)) return { ok: false, action: "deny", reason: rule.reason };
  }
  const env = options.env || process.env;
  const normalizedText = text.replace(/\\/g, "/");
  const roots = [protectedStateRoot(env), String(env.NEXUS_STATE_DIR || "").trim()];
  const touchesStateRoot = roots.some((root) => {
    const normalized = root.replace(/\\/g, "/").replace(/\/+$/, "");
    return normalized.length > 0 && normalizedText.includes(normalized);
  });
  if (/nexus-control[\\/]/i.test(text) || touchesStateRoot) {
    return { ok: false, action: "deny", reason: "implementer bash cannot touch protected Nexus state" };
  }
  return { ok: true, action: "allow" };
}

export { assessOrchestratorBash };

/**
 * @returns {{ ok: boolean, action?: "allow"|"deny", reason?: string, relative?: string }}
 */
/**
 * Direct mode is single-agent: deny Task dispatch of implementer, reviewer,
 * and plan-advisor so the orchestrator cannot reopen the multi-agent loop.
 */
export function assessDirectModeTask({ agent, tool, args = {}, runState = null } = {}) {
  if (!isDirectFastPath(runState)) return null;
  if (String(agent || "").trim() !== "orchestrator") return null;
  const name = String(tool || "").trim().toLowerCase();
  if (name !== "task" && name !== "call_omo_agent") return null;
  const role = normalizeSubagentRole(
    args.subagent_type ||
      args.subagentType ||
      args.agent ||
      args.type ||
      args.role ||
      "",
  );
  if (!role) {
    return {
      ok: false,
      action: "deny",
      reason:
        "direct mode is single-agent: do not Task-dispatch a child; edit and check in this session",
    };
  }
  return {
    ok: false,
    action: "deny",
    reason: `direct mode is single-agent: do not dispatch ${role}; continue in this session`,
  };
}

export function assessOrchestratorEdit({
  worktree,
  filePath,
  args = {},
  runState = null,
  env = process.env,
  lineLimit = null,
  lineCount = null,
} = {}) {
  if (!filePath || typeof filePath !== "string") {
    return { ok: false, action: "deny", reason: "edit path is missing" };
  }
  if (!worktree) {
    return { ok: false, action: "deny", reason: "edit has no worktree" };
  }
  const located = normalizeRelative(worktree, filePath);
  if (located.relative.startsWith("..") || path.isAbsolute(located.relative)) {
    return { ok: false, action: "deny", reason: "edit escapes the worktree", relative: located.relative };
  }
  const boundary = validateContainedPath(worktree, located.absolute, {
    allowMissing: true,
    rejectSymlinks: false,
  });
  if (!boundary.ok) {
    return {
      ok: false,
      action: "deny",
      reason: `edit violates filesystem boundary (${boundary.reason})`,
      relative: located.relative,
    };
  }
  if (isRunStateControlPath(located.relative) || resolvesIntoRunState(worktree, located.absolute)) {
    return {
      ok: false,
      action: "deny",
      reason: "orchestrator may not write Nexus run state (.opencode/runs, .opencode/active-run); only the nexus CLI writes it",
      relative: located.relative,
    };
  }
  if (isOrchestratorControlPath(located.relative)) {
    return { ok: true, action: "allow", reason: "control-plane", relative: located.relative };
  }
  const flag = String(env.NEXUS_DIRECT_ORCHESTRATOR_EDIT ?? "").trim().toLowerCase();
  if (flag === "0" || flag === "false" || flag === "off") {
    return { ok: false, action: "deny", reason: "direct orchestrator edits are disabled" };
  }
  if (!isDirectFastPath(runState)) {
    return { ok: false, action: "deny", reason: "production edits require direct mode" };
  }
  const limit =
    lineLimit == null || lineLimit === ""
      ? null
      : Number(lineLimit);
  if (Number.isFinite(limit) && limit >= 0) {
    const lines = Number.isFinite(lineCount) ? lineCount : editLineCount(args);
    if (lines > limit) {
      return {
        ok: false,
        action: "deny",
        reason: `direct-mode orchestrator edits are limited to ${limit} lines (got ${lines})`,
        relative: located.relative,
      };
    }
  }
  return { ok: true, action: "allow", reason: "direct-edit", relative: located.relative };
}

export function assessImplementerEdit({ worktree, filePath } = {}) {
  if (!filePath || !worktree) return { ok: true, action: "allow", reason: "unchecked" };
  const located = normalizeRelative(worktree, filePath);
  if (located.relative.startsWith("..") || path.isAbsolute(located.relative)) {
    return { ok: false, action: "deny", reason: "edit escapes the worktree" };
  }
  const boundary = validateContainedPath(worktree, located.absolute, {
    allowMissing: true,
    rejectSymlinks: false,
  });
  if (!boundary.ok) {
    return { ok: false, action: "deny", reason: `edit violates filesystem boundary (${boundary.reason})` };
  }
  if (isImplementerProtectedPath(located.relative)) {
    return { ok: false, action: "deny", reason: "implementer cannot edit orchestrator-owned state" };
  }
  return { ok: true, action: "allow", relative: located.relative };
}

export const NEXUS_AGENT_NAMES = new Set(["orchestrator", "implementer", "reviewer", "plan-advisor"]);

/**
 * A named agent that Nexus does not own must not edit during an active run.
 * This is the fail-closed fallback when an agent file is malformed and OpenCode
 * applies its default (allow) edit permission to that agent.
 */
export function assessUnknownAgentEdit({ agent, tool, runState = null } = {}) {
  if (!runState || typeof agent !== "string" || !agent.trim()) return null;
  if (NEXUS_AGENT_NAMES.has(agent)) return null;
  if (!EDIT_TOOLS.has(String(tool || "").trim().toLowerCase())) return null;
  return {
    ok: false,
    action: "deny",
    reason: `agent "${agent}" may not edit during an active Nexus run`,
  };
}

export function assessToolEdit({ agent, worktree, directory = worktree, input = {}, args = {}, runState = null, env } = {}) {
  const tool = editToolName(input);
  const deniedTask = assessDirectModeTask({ agent, tool, args, runState });
  if (deniedTask) return deniedTask;
  if (tool === "bash" || tool === "shell") {
    const command = args.command || args.cmd || "";
    if (agent === "orchestrator") return assessOrchestratorBash(command, { worktree, runState });
    if (agent === "implementer") return assessImplementerBash(command, { env });
    if (agent === "reviewer" || agent === "plan-advisor") {
      return assessAllowlistedBash(command, loadAgentBashRules(agent));
    }
    return null;
  }
  if (!EDIT_TOOLS.has(tool)) return null;
  const targets = collectEditTargets(args).map((target) => ({
    ...target,
    filePath: directory && typeof target.filePath === "string"
      ? path.resolve(directory, target.filePath)
      : target.filePath,
  }));
  if (targets.length === 0) {
    if (agent === "orchestrator" || agent === "implementer") {
      return { ok: false, action: "deny", reason: "edit path is missing" };
    }
    return null;
  }
  if (agent === "orchestrator") {
    let sawProduction = false;
    for (const target of targets) {
      if (isInstalledPackageEdit(worktree, target.filePath)) {
        return { ok: false, action: "deny", reason: "edits to the installed Nexus package are denied" };
      }
      const pathDecision = assessOrchestratorEdit({
        worktree,
        filePath: target.filePath,
        args: target.args,
        runState,
        env,
        lineLimit: null,
      });
      if (!pathDecision.ok) return pathDecision;
      if (pathDecision.reason === "control-plane") continue;
      sawProduction = true;
    }
    return { ok: true, action: "allow", reason: sawProduction ? "direct-edit" : "control-plane" };
  }
  if (agent === "implementer") {
    for (const target of targets) {
      if (isInstalledPackageEdit(worktree, target.filePath)) {
        return { ok: false, action: "deny", reason: "edits to the installed Nexus package are denied" };
      }
      const decision = assessImplementerEdit({ worktree, filePath: target.filePath });
      if (!decision.ok) return decision;
    }
    return { ok: true, action: "allow" };
  }
  return null;
}
