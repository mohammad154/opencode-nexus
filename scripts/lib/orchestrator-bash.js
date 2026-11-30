/**
 * Orchestrator bash policy. Deny is enforced in the plugin before OpenCode's
 * own permission rules see the command. Ask is presented to those rules so
 * the bash tool can prompt in the session.
 *
 * The command is tokenized as a POSIX-like word list and every segment must
 * match an exact read-only form or a named workflow form. Anything the
 * tokenizer cannot model (command substitution, backticks, unquoted
 * redirection, subshells, newlines, env assignments, unknown commands) is
 * denied. The decision for each segment is `allow`, `ask`, or `deny`; the
 * whole command gets the strictest of them.
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { evaluatePermissionRules } from "./permission-match.js";
import { isDirectFastPath } from "./fast-path.js";

const DENY = (reason) => ({ ok: false, action: "deny", reason });

function tokenize(command) {
  const text = String(command ?? "");
  if (/[\r\n]/.test(text)) return { ok: false, reason: "bash command cannot span lines" };
  if (text.includes("`") || text.includes("$(")) {
    return { ok: false, reason: "bash command substitution is not allowed" };
  }
  const segments = [];
  let tokens = [];
  let word = null;
  let quote = null;
  const flushWord = () => {
    if (word !== null) tokens.push(word);
    word = null;
  };
  const flushSegment = (separator) => {
    flushWord();
    if (tokens.length === 0) return false;
    segments.push({ tokens, separator });
    tokens = [];
    return true;
  };
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    const next = text[index + 1];
    if (quote === "'") {
      if (char === "'") quote = null;
      else word += char;
      continue;
    }
    if (quote === '"') {
      if (char === '"') quote = null;
      else if (char === "\\" && (next === '"' || next === "\\")) {
        word += next;
        index += 1;
      } else word += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      word = word ?? "";
      continue;
    }
    if (char === "\\") {
      if (next === undefined) return { ok: false, reason: "bash command ends with a backslash" };
      word = (word ?? "") + next;
      index += 1;
      continue;
    }
    if (/\s/.test(char)) {
      flushWord();
      continue;
    }
    if (char === ";" || char === "&" || char === "|") {
      const doubled = (char === "&" || char === "|") && next === char;
      if (doubled) index += 1;
      if (!flushSegment(doubled ? char + char : char)) {
        return { ok: false, reason: "bash command has an empty segment" };
      }
      continue;
    }
    if (char === "<" || char === ">" || char === "(" || char === ")") {
      return { ok: false, reason: "bash redirection and subshells are not allowed" };
    }
    word = (word ?? "") + char;
  }
  if (quote) return { ok: false, reason: "bash command has an unterminated quote" };
  if (!flushSegment(null) && segments.length > 0) {
    return { ok: false, reason: "bash command has an empty segment" };
  }
  if (segments.length === 0) return { ok: false, reason: "bash command is missing" };
  return { ok: true, segments };
}

export function tokenizeOrchestratorBash(command) {
  return tokenize(command);
}

/**
 * Split an orchestrator-style bash command into independent segments so each
 * piece can be permission checked separately (mirrors OpenCode's behavior
 * of chaining commands).
 */
export function splitOrchestratorBash(command) {
  const parsed = tokenize(command);
  if (!parsed.ok) return parsed;
  return {
    ok: true,
    segments: parsed.segments.map((seg) => ({
      tokens: seg.tokens,
      separator: seg.separator,
      // Reconstruct a stable segment string for permission pattern matching.
      text: seg.tokens.join(" "),
    })),
  };
}

const FIND_WRITE_OR_EXEC = /^(-delete|-exec|-execdir|-ok|-okdir|-fprint|-fprint0|-fprintf|-fls)$/;

function assessGit(tokens, options) {
  const sub = tokens[1];
  if (!sub) return DENY("git needs a subcommand");
  if (sub.startsWith("-")) {
    return DENY("git options before the subcommand (-c, -C, --git-dir) are not allowed");
  }
  const args = tokens.slice(2);
  const flags = args.filter((arg) => arg.startsWith("-"));
  const positionals = args.filter((arg) => !arg.startsWith("-"));
  switch (sub) {
    case "status":
    case "rev-parse":
      return { ok: true, action: "allow" };
    case "log":
    case "show":
    case "diff":
      if (args.some((arg) => /^--(output|ext-diff|textconv)/.test(arg))) {
        return DENY("git --output, --ext-diff and --textconv write files or run external programs");
      }
      return { ok: true, action: "allow" };
    case "symbolic-ref": {
      if (args.some((arg) => /^-[^-]*[dm]/.test(arg) || /^--delete/.test(arg))) {
        return DENY("git symbolic-ref may not change refs");
      }
      if (positionals.length !== 1) return DENY("git symbolic-ref may only read one ref");
      return { ok: true, action: "allow" };
    }
    case "worktree": {
      const verb = args[0];
      if (verb === "list") return { ok: true, action: "allow" };
      if (["add", "remove", "prune", "move", "repair", "lock", "unlock"].includes(verb)) {
        return { ok: true, action: "ask", reason: `git worktree ${verb} changes the lane layout` };
      }
      return DENY("git worktree supports only list and nexus lane commands");
    }
    case "branch": {
      if (flags.some((arg) => /^-[^-]*[dDmMcCf]/.test(arg) || /^--(delete|move|copy|force)/.test(arg))) {
        return DENY("branch deletion, rename, copy and force are performed by nexus-branch-cleanup");
      }
      if (flags.some((arg) => /^-[^-]*u/.test(arg) || /^--(set-upstream-to|unset-upstream|edit-description)/.test(arg))) {
        return { ok: true, action: "ask", reason: "branch upstream changes need approval" };
      }
      const listing = flags.some((arg) => /^(-l|--list|--contains|--no-contains|--merged|--no-merged|--points-at)/.test(arg));
      if (positionals.length > 0 && !listing) return DENY("branch creation is done with git checkout -b");
      return { ok: true, action: "allow" };
    }
    case "checkout":
      return assessCheckout(args, options);
    case "merge":
      return { ok: true, action: "allow" };
    case "push":
    case "reset":
    case "clean":
      return { ok: true, action: "ask", reason: `git ${sub} needs approval` };
    default:
      return DENY(`git ${sub} is not in the orchestrator allowlist`);
  }
}

function pathExistsInWorktree(worktree, name) {
  try {
    return fs.existsSync(path.join(worktree, name));
  } catch {
    return true;
  }
}

function gitSucceeds(worktree, args) {
  const result = spawnSync("git", ["-C", worktree, ...args], {
    stdio: "ignore",
    timeout: 10000,
  });
  return result.status === 0;
}

/**
 * Only three checkouts are allowed: create a branch with `-b <new>`, switch to
 * an existing local branch, or move to one commit. Any other operand or flag
 * can restore paths or reset work. A single operand that names a worktree path
 * restores that file, so it asks. A local branch wins over a same-named path,
 * matching git's own resolution.
 */
function assessCheckout(args, options) {
  const flags = args.filter((arg) => arg.startsWith("-"));
  const positionals = args.filter((arg) => !arg.startsWith("-"));
  if (flags.length === 1 && flags[0] === "-b") {
    if (positionals.length !== 1) {
      return DENY("git checkout -b takes one new branch name and no start point or paths");
    }
    return { ok: true, action: "allow" };
  }
  if (flags.length > 0) {
    return DENY("git checkout flags (-f, -B, -p, --ours, --pathspec-from-file, --) can discard work");
  }
  if (positionals.length !== 1) {
    return DENY("git checkout with a tree-ish and paths or several operands can discard work");
  }
  const [target] = positionals;
  if (!options.worktree) return DENY("git checkout target cannot be verified without a worktree");
  if (target === "." || target === ".." || /[*?[\]]/.test(target) || target.startsWith(":")) {
    return DENY(`git checkout ${target} is a pathspec that can restore many files at once`);
  }
  if (gitSucceeds(options.worktree, ["show-ref", "--verify", "--quiet", `refs/heads/${target}`])) {
    return { ok: true, action: "allow" };
  }
  if (pathExistsInWorktree(options.worktree, target)) {
    return { ok: true, action: "ask", reason: `git checkout ${target} restores a path and discards its local changes` };
  }
  if (gitSucceeds(options.worktree, ["rev-parse", "--verify", "--quiet", `${target}^{commit}`])) {
    return { ok: true, action: "allow" };
  }
  return DENY(`git checkout ${target} is neither a local branch nor a commit`);
}

function assessNpm(tokens) {
  if (tokens[1] === "test") return { ok: true, action: "allow" };
  if (tokens[1] === "run" && /^(test|build)/.test(tokens[2] || "")) {
    return { ok: true, action: "allow" };
  }
  return DENY("npm is limited to test and build scripts");
}

function isDirectExecutionState(options = {}) {
  const rs = options.runState;
  return Boolean(
    rs &&
      isDirectFastPath(rs) &&
      (rs.state === "IMPLEMENTING" || rs.state === "VERIFYING"),
  );
}

const DIRECT_RUNNER_ALLOW = new Set([
  "python3",
  "python",
  "node",
  "bun",
  "cargo",
  "go",
  "ruff",
  "mypy",
  "tsc",
  "uv",
]);

function assessSegment(tokens, options) {
  const [name, ...args] = tokens;
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(name)) {
    return DENY("environment assignments before a command are not allowed");
  }
  switch (name) {
    case "nexus":
    case "ls":
    case "cat":
    case "head":
    case "tail":
    case "wc":
    case "pwd":
    case "which":
    case "file":
    case "stat":
    case "sort":
    case "uniq":
    case "cut":
    case "tr":
    case "jq":
    case "realpath":
    case "readlink":
    case "dirname":
    case "basename":
      return { ok: true, action: "allow" };
    case "pytest":
    case "eslint":
      return { ok: true, action: "allow" };
    case "tsc":
      if (args.includes("--noEmit")) return { ok: true, action: "allow" };
      break;
    case "ruff":
      if (tokens[1] === "check") return { ok: true, action: "allow" };
      break;
    case "cargo":
      if (["test", "check", "build"].includes(tokens[1])) return { ok: true, action: "allow" };
      break;
    case "go":
      if (["test", "vet", "build"].includes(tokens[1])) return { ok: true, action: "allow" };
      break;
    case "bun":
      if (
        tokens[1] === "--version" ||
        tokens[1] === "test" ||
        (tokens[1] === "run" && /^(test|build)/.test(tokens[2] || ""))
      ) {
        return { ok: true, action: "allow" };
      }
      break;
    case "node":
      if (tokens[1] === "--version" || tokens[1] === "--test") {
        return { ok: true, action: "allow" };
      }
      break;
    case "rg":
    case "grep":
      if (args.some((arg) => arg.startsWith("--pre"))) {
        return DENY("rg --pre and --pre-glob run an external program");
      }
      return { ok: true, action: "allow" };
    case "find":
      if (tokens.some((arg) => FIND_WRITE_OR_EXEC.test(arg) || /^-(exec|ok|fprint|fls)/.test(arg))) {
        return DENY("find -delete, -exec, -ok and -fprint write or run commands");
      }
      return { ok: true, action: "allow" };
    case "git":
      return assessGit(tokens, options);
    case "npm":
      return assessNpm(tokens);
    case "python3":
    case "python":
      if (tokens.length === 2 && tokens[1] === "--version") return { ok: true, action: "allow" };
      if (tokens[1] === "-m" && ["pytest", "unittest"].includes(tokens[2])) {
        return { ok: true, action: "allow" };
      }
      break;
    case "bash":
      if (tokens[1] !== "scripts/nexus-branch-cleanup.sh") {
        return DENY("bash is limited to scripts/nexus-branch-cleanup.sh");
      }
      if (args.some((arg) => arg.includes("--force-discard"))) {
        return { ok: true, action: "ask", reason: "force-discard needs approval" };
      }
      return { ok: true, action: "allow" };
    default:
      break;
  }
  if (isDirectExecutionState(options) && DIRECT_RUNNER_ALLOW.has(name)) {
    const joined = tokens.join(" ");
    if (/nexus-control|\.opencode[\\/]runs/i.test(joined)) {
      return DENY("direct-mode bash cannot touch protected Nexus run state");
    }
    return { ok: true, action: "ask", reason: "direct-bash" };
  }
  if (name === "python3") return DENY("python3 is limited to --version or -m pytest/unittest");
  return DENY(`${name || "command"} is not in the orchestrator bash allowlist`);
}

const RANK = { allow: 0, ask: 1, deny: 2 };

/**
 * OpenCode's bash tool prompts when the command text matches an ask rule.
 * `git checkout <path>` matches the allow rule for a branch name, so the
 * plugin rewrites only that ask onto this form. `--` is still a checker deny
 * when the agent types it; this spelling is produced after ask so OpenCode
 * can prompt. OpenCode's Always-allow prefix for git is the first two tokens
 * (`git checkout *`), not `git -c *`, which would open other agents to
 * config-driven shell execution.
 */
export const CHECKOUT_ASK_COMMAND = "git checkout --";

function quoteShellWord(token) {
  const text = String(token);
  if (text.length > 0 && /^[A-Za-z0-9_@%+=:,./~-]+$/.test(text)) return text;
  return `'${text.replaceAll("'", `'\\''`)}'`;
}

function renderSegment(tokens) {
  return tokens.map(quoteShellWord).join(" ");
}

function joinRendered(segments) {
  let command = "";
  for (const segment of segments) {
    command += segment.shown;
    if (!segment.separator) continue;
    command += segment.separator === "&&" || segment.separator === "||"
      ? ` ${segment.separator} `
      : `${segment.separator} `;
  }
  return command;
}

function checkoutAskCommand(tokens) {
  if (tokens[0] !== "git" || tokens[1] !== "checkout") return null;
  if (tokens.length !== 3) return null;
  return `${CHECKOUT_ASK_COMMAND} ${quoteShellWord(tokens[2])}`;
}

/**
 * OpenCode remembers Always-allow as the BashArity prefix plus ` *`.
 * For git the arity is 2, so `git checkout -- path` becomes `git checkout *`.
 *
 * @param {string} command
 * @returns {string|null}
 */
export function openCodeGitAlwaysPattern(command) {
  const parsed = tokenize(command);
  if (!parsed.ok || parsed.segments.length !== 1) return null;
  const tokens = parsed.segments[0].tokens;
  if (tokens[0] !== "git" || tokens.length < 2) return null;
  return `git ${tokens[1]} *`;
}

/**
 * Command text OpenCode's bash tool should see for a checker ask.
 *
 * On OpenCode 1.19 the plugin `permission.ask` hook is never called. The bash
 * tool prompts from its own permission check after `tool.execute.before`, and
 * that check uses the command text. Commands that are already an ask rule
 * stay unchanged. A path checkout, which the static rules allow, is rewritten
 * onto `CHECKOUT_ASK_COMMAND` so the same check prompts instead of running it.
 * The rewritten text is not passed through the checker: the checker denies
 * `--`, and this form exists only so an ask can be approved in the session.
 *
 * @param {string} command
 * @param {{ worktree?: string, rules?: Record<string, string> }} [options]
 * @returns {string}
 */
export function commandForOrchestratorAsk(command, options = {}) {
  const parsed = tokenize(command);
  if (!parsed.ok) return command;
  const rules = options.rules;
  let changed = false;
  const rendered = [];
  for (const segment of parsed.segments) {
    const text = renderSegment(segment.tokens);
    const decision = assessSegment(segment.tokens, options);
    let shown = text;
    const staticAction = rules ? evaluatePermissionRules(rules, text) : "ask";
    if (decision.ok && decision.action === "ask" && staticAction !== "ask") {
      const prompted = checkoutAskCommand(segment.tokens);
      if (prompted && (!rules || evaluatePermissionRules(rules, prompted) === "ask")) {
        shown = prompted;
        changed = true;
      }
    }
    rendered.push({ shown, separator: segment.separator });
  }
  return changed ? joinRendered(rendered) : command;
}

/**
 * True when OpenCode's bash tool will prompt for this command text.
 * The tool evaluates each simple command, not the saved "always" pattern.
 *
 * @param {string} command
 * @param {Record<string, string>} rules
 */
export function presentedBashPrompts(command, rules) {
  const parsed = tokenize(command);
  if (!parsed.ok || !rules) return false;
  let sawAsk = false;
  for (const segment of parsed.segments) {
    const action = evaluatePermissionRules(rules, renderSegment(segment.tokens));
    if (action === "deny") return false;
    if (action === "ask") sawAsk = true;
  }
  return sawAsk;
}

/**
 * @param {string} command
 * @param {{ worktree?: string }} [options] worktree enables path checks for
 *   `git checkout <name>`; without it such checkouts ask.
 * @returns {{ ok: boolean, action: "allow"|"ask"|"deny", reason?: string }}
 */
export function assessOrchestratorBash(command, options = {}) {
  const parsed = tokenize(command);
  if (!parsed.ok) return DENY(parsed.reason);
  let verdict = { ok: true, action: "allow" };
  for (const segment of parsed.segments) {
    const result = assessSegment(segment.tokens, options);
    if (RANK[result.action] > RANK[verdict.action]) verdict = result;
    if (verdict.action === "deny") return verdict;
  }
  return verdict;
}
