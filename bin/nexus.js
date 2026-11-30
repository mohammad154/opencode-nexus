#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { projectInit } from "../scripts/lib/project-init.js";
import {
  CANONICAL_AGENTS,
  PLANNING_AGENTS,
} from "../scripts/lib/constants.js";
import { validatePlanAdvisorModelDiversity } from "../scripts/lib/planning.js";

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(fs.readFileSync(path.join(pkgRoot, "package.json"), "utf8"));

const USAGE = `OpenCode Nexus ${pkg.version}

Usage:
  nexus <command> [flags]

Commands:
  install        Install or update OpenCode agents and plugin config
  update         Same as install (idempotent)
  uninstall      Remove Nexus OpenCode agents and plugin config
  project-init   Bootstrap .opencode/ in the current project (external repos)
  next           Deterministic next orchestrator action (dispatch / transition / skill)
  advance        Run the deterministic chain to the next agent/user boundary
  trace          Requirement/criterion coverage matrix for a run (read-only)
  lane           Guarded parallel execution (plan, start, status, join, abort)
  run            Workflow state machine (init, classify, transition, status, inspect, ...)
  impact         Nexus Impact Engine (git + AST + affected tests)
  blast          Alias for impact (compatibility)
  classify       Risk classifier CLI
  triage         Choose direct or standard execution (compact tasks skip the slow pipeline)
  estimate       Estimate minimum agent calls for a plan
  plan-check     Deterministic PLAN.md linter (no LLM calls)
  project-profile Advisory cached project recon facts (commands, CI, guides)
  review-package Build deterministic reviewer briefing (task|final)
  eval           Reviewer planted-defect eval harness (oracle/rubber suites)
  worktree       Manage task worktrees (create, list, remove)
  baseline       Capture verification baseline for current project / run
  verify         Run deterministic verification (--baseline, --compare, --resume)
  version        Print the package version
  doctor         Check local prerequisites and project readiness
  help           Show this message

Examples:
  npx ${pkg.name}@latest install
  nexus project-init
  nexus run init --run-id demo
  nexus next
  nexus next --json
  nexus advance
  nexus advance --json
  nexus advance --dry-run
  nexus trace
  nexus trace --json
  nexus lane plan --max-concurrency 2
  nexus lane start --unit unit-2
  nexus lane join --unit unit-2
  nexus run status
  nexus run inspect
  nexus classify --files 2 --lines 40 --class small-feature-with-tests --focused
  nexus impact --json
  nexus baseline
  nexus verify
  nexus verify --resume
  nexus verify --baseline
  nexus estimate --tasks 3
  nexus plan-check --json
  nexus project-profile --json
  nexus review-package --scope task --json
  nexus eval reviewer --json
  nexus worktree create --task task-1 --base HEAD
  nexus doctor

V5 migration flag forwarded to install.sh:
  --prune-optional-agents  Remove retired V4 agent artifacts (normally automatic)

Clone-dev fallback (inside this repo only):
  node scripts/nexus-run.js ...
`;

const RUN_HELP = `Usage: nexus run <subcommand> [flags]

Subcommands:
  init              Create a run (--run-id <id>)
  next              Deterministic next action (alias of nexus next)
  advance           Run the deterministic chain to the next boundary (alias of nexus advance)
  trace             Requirement/criterion coverage matrix (alias of nexus trace)
  lane              Guarded parallel execution (alias of nexus lane)
  classify          Classify and optionally apply (--apply)
  transition        Transition state (--to STATE; PLANNED supports --plan-check)
  validate-handoff  Validate a handoff JSON (--role ROLE --file path)
  handoff-template  Print a minimal valid handoff JSON template (--role ROLE)
  status            Show run state
  resume            Resume from durable state
  drift             Assess plan drift
  can-transition    Check if a transition is legal
  inspect           Trajectory + artifact digests + gate failures
  worktree          Manage task worktrees (create, list, remove)
  baseline          Capture verification baseline (--run-id <id>)
  verify            Run deterministic verification (--baseline, --compare, --resume)
  cleanup           Remove a private baseline .git only when HEAD is still that one commit

Transition handoffs:
  --implementer-handoff-file <path>  Complete implementer handoff (legacy: --handoff-file)
  --review-handoff-file <path>       Complete reviewer handoff

Exit codes: 0 ok, 2 validation failure, 3 illegal transition
`;

function fail(message, code = 1) {
  console.error(message);
  process.exit(code);
}

function scriptPath(name) {
  const p = path.join(pkgRoot, "scripts", name);
  if (!fs.existsSync(p)) {
    fail(`Missing scripts/${name} in ${pkgRoot}`);
  }
  return p;
}

function runNodeScript(scriptName, args, { cwd = process.cwd() } = {}) {
  const script = scriptPath(scriptName);
  const result = spawnSync(process.execPath, [script, ...args], {
    // Inherit stdio so large --json payloads are not truncated when this
    // process is itself spawned with piped stdout (macOS CI).
    stdio: "inherit",
    cwd,
    env: {
      ...process.env,
      NEXUS_PKG_ROOT: pkgRoot,
    },
  });
  if (result.error) {
    fail(result.error.message);
  }
  if (result.signal) {
    console.error(`Terminated by ${result.signal}`);
    process.exitCode = 1;
    return;
  }
  process.exitCode = result.status ?? 1;
}

function runNodeScriptSync(scriptName, args, { cwd = process.cwd() } = {}) {
  const script = scriptPath(scriptName);
  return spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    cwd,
    env: {
      ...process.env,
      NEXUS_PKG_ROOT: pkgRoot,
    },
  });
}

function runBash(scriptName, args) {
  const script = path.join(pkgRoot, scriptName);
  if (!fs.existsSync(script)) {
    fail(`Missing ${scriptName} in ${pkgRoot}`);
  }
  const child = spawn("bash", [script, ...args], {
    stdio: "inherit",
    env: process.env,
  });
  child.on("error", (err) => {
    if (err.code === "ENOENT") {
      fail("bash is required to install or uninstall Nexus (Git Bash or WSL on Windows).");
    }
    fail(err.message);
  });
  child.on("exit", (code, signal) => {
    if (signal) fail(`Terminated by ${signal}`, 1);
    process.exit(code ?? 1);
  });
}

function hasCommand(name) {
  const dirs = (process.env.PATH || "").split(path.delimiter);
  const exts =
    process.platform === "win32" ? [".exe", ".cmd", ".bat", ".com", ""] : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      try {
        if (fs.existsSync(path.join(dir, name + ext))) return true;
      } catch {
        // ignore unreadable PATH entries
      }
    }
  }
  return false;
}

function pluginEntries(config) {
  return Array.isArray(config.plugin) ? config.plugin : [];
}

function isNexusPluginSpec(spec) {
  if (typeof spec !== "string") return false;
  return (
    spec === pkg.name ||
    spec.startsWith(`${pkg.name}@`) ||
    spec === "nexus@git+https://github.com/mohammad154/opencode-nexus.git"
  );
}

function localNexusPluginOverride(configDir) {
  const candidate = path.join(configDir, "plugins", "nexus.js");
  try {
    // Match install.sh: a live symlink at this exact Nexus plugin path is an
    // intentional local override. A regular file or broken link should not
    // suppress the normal package-install diagnostic.
    return fs.lstatSync(candidate).isSymbolicLink() && fs.existsSync(candidate)
      ? candidate
      : null;
  } catch {
    return null;
  }
}

function isGitRepo(cwd = process.cwd()) {
  const r = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], {
    cwd,
    encoding: "utf8",
  });
  return r.status === 0 && String(r.stdout || "").trim() === "true";
}

function readActiveRunSummary(worktree) {
  const runsRoot = path.join(worktree, ".opencode", "runs");
  if (!fs.existsSync(runsRoot)) return null;
  try {
    const dirs = fs
      .readdirSync(runsRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
    let best = null;
    for (const id of dirs) {
      const p = path.join(runsRoot, id, "state.json");
      if (!fs.existsSync(p)) continue;
      const s = JSON.parse(fs.readFileSync(p, "utf8"));
      if (s.state === "COMPLETED" || s.state === "FAILED") continue;
      if (!best || (s.updated_at || "") > (best.updated_at || "")) best = s;
    }
    return best;
  } catch {
    return null;
  }
}

function cmdProjectInit() {
  const worktree = process.cwd();
  const result = projectInit(worktree, {
    pkgVersion: pkg.version,
    pkgName: pkg.name,
    pkgRoot,
  });

  console.log(
    JSON.stringify(
      {
        ok: true,
        message: "Nexus project bootstrap complete",
        ...result,
        impact_engine: "nexus-impact",
      },
      null,
      2,
    ),
  );
}

function cmdRun(args) {
  if (args.length === 0 || args[0] === "help" || args[0] === "--help" || args[0] === "-h") {
    console.log(RUN_HELP.trimEnd());
    return;
  }
  if (args[0] === "next") {
    cmdNext(args.slice(1));
    return;
  }
  if (args[0] === "advance") {
    runNodeScript("nexus-advance.js", args.slice(1));
    return;
  }
  if (args[0] === "trace") {
    runNodeScript("nexus-trace.js", args.slice(1));
    return;
  }
  if (args[0] === "lane") {
    runNodeScript("nexus-lane.js", args.slice(1));
    return;
  }
  runNodeScript("nexus-run.js", args);
}

function cmdBlast(args) {
  runNodeScript("nexus-blast.js", args);
}

function cmdImpact(args) {
  runNodeScript("nexus-impact.js", args);
}

function cmdClassify(args) {
  runNodeScript("nexus-classify.js", args);
}

function cmdEstimate(args) {
  runNodeScript("nexus-estimate-calls.js", args);
}

function cmdPlanCheck(args) {
  runNodeScript("nexus-plan-check.js", args);
}

function cmdWorktree(args) {
  runNodeScript("nexus-worktree.js", args);
}

function cmdBaseline(args) {
  runNodeScript("nexus-run.js", ["baseline", ...args]);
}

function cmdVerify(args) {
  runNodeScript("nexus-run.js", ["verify", ...args]);
}

function cmdNext(args) {
  runNodeScript("nexus-next.js", args);
}

function doctor() {
  const configDir =
    process.env.OPENCODE_CONFIG_DIR || path.join(os.homedir(), ".config", "opencode");
  const configFile = path.join(configDir, "opencode.json");
  const agentsDir = path.join(configDir, "agents");
  const worktree = process.cwd();
  const canonical = CANONICAL_AGENTS;

  const rows = [
    ["node", true, process.version],
    ["bash", hasCommand("bash"), hasCommand("bash") ? "found" : "missing"],
    ["jq", hasCommand("jq"), hasCommand("jq") ? "found" : "missing (required to install)"],
    ["git", hasCommand("git"), hasCommand("git") ? "found" : "missing"],
    [
      "impact-engine",
      fs.existsSync(scriptPath("nexus-impact.js")),
      "scripts/nexus-impact.js (Nexus Impact Engine)",
    ],
    [
      "opencode",
      hasCommand("opencode"),
      hasCommand("opencode") ? "found" : "not detected (config can still be installed)",
    ],
    [
      "cli-run",
      fs.existsSync(scriptPath("nexus-run.js")),
      "nexus run forwards to package scripts/nexus-run.js",
    ],
  ];

  let pluginOk = false;
  let pluginDetail = `no ${configFile}`;
  if (fs.existsSync(configFile)) {
    try {
      const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
      const matches = pluginEntries(config).filter(isNexusPluginSpec);
      const localPlugin = localNexusPluginOverride(configDir);
      if (localPlugin) {
        pluginOk = matches.length === 0;
        pluginDetail = pluginOk
          ? `local override: ${localPlugin}`
          : `local override conflicts with package plugin entries: ${matches.join(", ")}`;
      } else {
        pluginOk = matches.length === 1;
        pluginDetail = pluginOk
          ? matches[0]
          : matches.length === 0
            ? "plugin not configured"
            : `unexpected plugin entries: ${matches.join(", ")}`;
      }
    } catch (err) {
      pluginDetail = `unreadable: ${err.message}`;
    }
  }
  rows.push(["plugin", pluginOk, pluginDetail]);

  const missingAgents = canonical.filter(
    (name) => !fs.existsSync(path.join(agentsDir, `${name}.md`)),
  );
  rows.push([
    "agents",
    missingAgents.length === 0,
    missingAgents.length === 0
      ? `${canonical.length} canonical agents in ${agentsDir}`
      : `missing: ${missingAgents.join(", ")}`,
  ]);

  const missingPlanningAgents = PLANNING_AGENTS.filter(
    (name) => !fs.existsSync(path.join(agentsDir, `${name}.md`)),
  );
  rows.push([
    "planning-agent",
    missingPlanningAgents.length === 0,
    missingPlanningAgents.length === 0
      ? `${PLANNING_AGENTS.length} conditional planning agent in ${agentsDir}`
      : `missing: ${missingPlanningAgents.join(", ")}`,
  ]);

  if (fs.existsSync(configFile)) {
    try {
      const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
      const diversity = validatePlanAdvisorModelDiversity({
        orchestratorModel: config.agent?.orchestrator?.model,
        planAdvisorModel: config.agent?.["plan-advisor"]?.model,
      });
      rows.push([
        "planning-model",
        diversity.ok,
        diversity.ok
          ? diversity.warning || "orchestrator and plan-advisor models differ"
          : diversity.error,
      ]);
    } catch (err) {
      rows.push(["planning-model", false, `unreadable: ${err.message}`]);
    }
  }

  if (isGitRepo(worktree)) {
    const opencodeDir = path.join(worktree, ".opencode");
    const opencodeOk = fs.existsSync(opencodeDir);
    rows.push([
      "project-opencode",
      opencodeOk,
      opencodeOk
        ? `.opencode/ present in ${worktree}`
        : "missing — run: nexus project-init",
    ]);

    const impactDir = path.join(worktree, ".opencode", "impact");
    const impactOk = fs.existsSync(impactDir);
    rows.push([
      "project-impact",
      true,
      impactOk
        ? ".opencode/impact/ present"
        : "optional — run: nexus impact --json",
    ]);
    const activeRun = readActiveRunSummary(worktree);
    if (activeRun) {
      rows.push([
        "project-run",
        activeRun.state !== "BLOCKED",
        `active run ${activeRun.run_id}: ${activeRun.state}${
          activeRun.state === "BLOCKED" ? " — reconcile before continuing" : ""
        }`,
      ]);
    } else {
      const status = runNodeScriptSync("nexus-run.js", ["status"], { cwd: worktree });
      const statusOk = status.status === 0;
      rows.push([
        "project-run",
        statusOk,
        statusOk
          ? "nexus run status ok (no active non-terminal run)"
          : `nexus run status failed (exit ${status.status ?? "unknown"})`,
      ]);
    }
  }

  const width = Math.max(...rows.map(([name]) => name.length));
  let failed = 0;
  console.log(`Nexus ${pkg.version} (${pkg.name})`);
  console.log(`Package root: ${pkgRoot}`);
  console.log(`CLI path: ${process.argv[1] || "unknown"}`);
  console.log(`Worktree: ${worktree}`);
  console.log("");
  for (const [name, ok, detail] of rows) {
    const mark = ok ? "ok" : "!!";
    if (!ok) failed += 1;
    console.log(`${mark}  ${name.padEnd(width)}  ${detail}`);
  }
  if (failed > 0) {
    console.log("");
    console.log(`${failed} check(s) failed. Run: nexus install && nexus project-init`);
    process.exit(1);
  }
  console.log("");
  console.log("All checks passed.");
}

const [command, ...args] = process.argv.slice(2);

switch (command) {
  case "install":
  case "update":
    console.log(`OpenCode Nexus ${pkg.version} from ${pkgRoot}`);
    runBash("install.sh", args);
    break;
  case "uninstall":
    runBash("uninstall.sh", args);
    break;
  case "project-init":
    cmdProjectInit();
    break;
  case "next":
    cmdNext(args);
    break;
  case "advance":
    runNodeScript("nexus-advance.js", args);
    break;
  case "trace":
    runNodeScript("nexus-trace.js", args);
    break;
  case "lane":
    runNodeScript("nexus-lane.js", args);
    break;
  case "run":
    cmdRun(args);
    break;
  case "blast":
    cmdBlast(args);
    break;
  case "impact":
    cmdImpact(args);
    break;
  case "classify":
    cmdClassify(args);
    break;
  case "triage":
    runNodeScript("nexus-triage.js", args);
    break;
  case "estimate":
    cmdEstimate(args);
    break;
  case "plan-check":
    cmdPlanCheck(args);
    break;
  case "project-profile":
    runNodeScript("nexus-project-profile.js", args);
    break;
  case "review-package":
    runNodeScript("nexus-review-package.js", args);
    break;
  case "eval": {
    const [sub, ...rest] = args;
    if (sub === "reviewer" || sub === undefined) {
      runNodeScript(
        "nexus-eval-reviewer.js",
        sub === "reviewer" ? rest : args,
      );
    } else {
      fail(`Unknown eval suite: ${sub}. Use: nexus eval reviewer`);
    }
    break;
  }
  case "worktree":
    cmdWorktree(args);
    break;
  case "baseline":
    cmdBaseline(args);
    break;
  case "verify":
    cmdVerify(args);
    break;
  case "version":
  case "--version":
  case "-v":
    console.log(pkg.version);
    break;
  case "doctor":
    doctor();
    break;
  case undefined:
  case "help":
  case "--help":
  case "-h":
    console.log(USAGE.trimEnd());
    break;
  default:
    fail(`${USAGE.trimEnd()}\n\nError: unknown command: ${command}`);
}
