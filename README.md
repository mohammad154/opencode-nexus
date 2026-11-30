# OpenCode Nexus

<p align="center">
  <img src="./docs/assets/opencode-nexus-wordmark.svg" alt="OpenCode Nexus wordmark — plan, map, build, review" width="960">
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@mohammad154/opencode-nexus"><img src="https://img.shields.io/npm/v/%40mohammad154%2Fopencode-nexus?style=flat-square&label=npm" alt="npm package"></a>
  <a href="https://github.com/mohammad154/opencode-nexus/blob/main/LICENSE"><img src="https://img.shields.io/npm/l/%40mohammad154%2Fopencode-nexus?style=flat-square" alt="MIT license"></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%E2%89%A520-3c873a?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 20 or newer"></a>
</p>

<p align="center"><strong>Fixed three-agent execution workflow with conditional planning advice for <a href="https://opencode.ai">OpenCode</a>.</strong></p>

Nexus installs a predictable team into OpenCode: **orchestrator**, **implementer**, and **reviewer** for execution, plus the conditional planning-only **plan-advisor** — with the **Nexus Impact Engine**, TDD evidence, isolated worktrees, and durable run state under `.opencode/`.

```text
you describe the work
        ↓
orchestrator brainstorms → plans
        ↓
(advisor required? plan-advisor → plan-check)
        ↓
(for each execution unit) pre-impact → implementer → post-impact + verify → reviewer
        ↓
REQUEST_CHANGES? → fresh pre-impact → implementer → reviewer (auto)
        ↓
multi-unit → final integration review → final verify → finish
single-unit + unchanged review evidence → final verify → finish
```

**Principle:** LLM proposes. Scripts measure. Tests prove. Independent reviewer approves. State machine decides.

**Three invariants:** (1) brainstorm + plan every request (2) fresh impact before every implementer (3) reviewer APPROVED every execution unit — and `COMPLETED` requires that every planned unit and acceptance criterion is demonstrably covered.

Package: [`@mohammad154/opencode-nexus`](https://www.npmjs.com/package/@mohammad154/opencode-nexus) · package release line 4.x · workflow protocol v5 · Node 20+ · MIT

The package release line and workflow protocol are separate identifiers: a
`4.x.y` npm package carries the fixed **Nexus workflow protocol v5**. Runtime
activation is tied to the exact primary OpenCode agent `orchestrator`; Build,
Plan, custom agents, and subagents remain ordinary OpenCode agents.

> The unscoped name `opencode-nexus` on npm is a **different** project. Always use `@mohammad154/opencode-nexus`.

---

## Contents

- [At a glance](#at-a-glance)
- [Quick start](#quick-start)
- [Prerequisites](#prerequisites)
- [Install](#install)
- [Use it](#use-it)
- [How the workflow works](#how-the-workflow-works)
- [Skill access](#skill-access)
- [Customize models](#customize-models)
- [Uninstall](#uninstall)
- [Verify / tests](#verify--tests)
- [Repository layout](#repository-layout)
- [Further reading](#further-reading)

---

## At a glance

Nexus gives OpenCode a repeatable delivery loop with explicit ownership and evidence at each handoff:

| Capability | What it adds |
|---|---|
| **Orchestration** | Fixed execution pipeline: brainstorm → plan → per-unit impact/implement/review loop |
| **Impact mapping** | Built-in Nexus Impact Engine (git + AST + imports + tests) before every implementer |
| **Safe implementation** | Production edits only via implementer, with branch, worktree, and handoff context |
| **Always-on review** | Single `reviewer` on every execution unit; auto fix-loop on REQUEST_CHANGES |
| **Guarded parallelism** | Independent units' implementers run concurrently in isolated lanes, joined by rebase so every parent gate runs unchanged |
| **Durable state** | Stores plans, tasks, handoffs, impact reports, and run state so interrupted work can recover |
| **Runtime integrity** | Freezes scope policy and orchestrator-owned `.opencode` state before implementation; tampering blocks verification |

### Installed agents

After install, OpenCode has three canonical execution agents plus one planning-only specialist:

| Agent | Role |
|---|---|
| `orchestrator` | Owns the fixed workflow, plan, and execution-unit loop |
| `implementer` | Implements one execution unit, running targeted checks after its internal steps |
| `reviewer` | Reviews each verified execution unit, then the whole branch for multi-unit integration |
| `plan-advisor` | Conditional read-only challenge when the persisted planning decision requires it; never executes code |

Nexus also installs a plugin and model config, with the **Nexus Impact Engine** as the primary canonical evidence provider.

Plans, run state, handoffs, and impact reports live in `.opencode/`.

## Skill access

OpenCode discovers skills from a shared path, then hides any skill whose `skill`
permission is `deny` for the current agent. A denied skill is absent from that
agent's skill list and `skill({ name })` is rejected. Nexus installs one global
rule, `permission.skill["nexus-*"] = "deny"`, and adds a later per-agent allow
only where the role needs it. The last matching rule wins, so a specific allow
overrides the global deny for that agent alone.

`blast-radius` is deprecated and is not a loadable skill.

| Skill | orchestrator | implementer | reviewer | plan-advisor | build, plan, custom with no later skill rule |
|---|---|---|---|---|---|
| `nexus-using-nexus` | allow | deny | deny | deny | deny |
| `nexus-brainstorming` | allow | deny | deny | deny | deny |
| `nexus-writing-plans` | allow | deny | deny | deny | deny |
| `nexus-orchestrating` | allow | deny | deny | deny | deny |
| `nexus-using-feature-branches` | allow | deny | deny | deny | deny |
| `nexus-finishing-a-development-branch` | allow | deny | deny | deny | deny |
| `nexus-reconcile` | allow | deny | deny | deny | deny |
| `nexus-outcome-memory` | allow | deny | deny | deny | deny |
| `nexus-impact-analysis` | allow | allow | allow | deny | deny |

The orchestrator allow is the pattern `nexus-*`, so it can load every workflow
skill above. implementer and reviewer receive only the id
`nexus-impact-analysis`, so they can read an impact report and cannot load
orchestrator workflow skills. plan-advisor keeps its own prompt and receives no
Nexus skill allow. build, plan, and a custom agent with no skill rule of its
own inherit the global deny. A later rule on that specific agent, such as
`skill: {"*": "allow"}`, overrides the global deny. OpenCode uses the last
matching rule.

These rules govern the skill tool. They do not change shell permissions. An
agent that can already run arbitrary shell commands can still invoke the
`nexus` CLI directly; blocking that requires a separate shell policy.

Nexus assumes the OpenCode OS user and the project code it runs are trusted.
Shell tools and project checks run with that user's filesystem permissions,
including access to Nexus records outside the worktree. Use OS-level isolation
when running untrusted project code.

---

## Quick start

Do this once on your machine, then open any project in OpenCode.

**1. Install the tools Nexus needs** (details in [Prerequisites](#prerequisites)):

- Node.js 20+, Git, Bash, [`jq`](https://jqlang.org/)
- [OpenCode](https://opencode.ai/docs/installation/)
- The **Nexus Impact Engine** is built-in and requires no external binaries.

**2. Install the Nexus CLI globally, then set up OpenCode:**

```bash
npm install -g @mohammad154/opencode-nexus@latest
nexus install
```

`npm install -g` only puts the `nexus` command on your machine (including `~/.local/bin` when npm's global prefix is not on `PATH`). Run `nexus install` afterward so OpenCode gets the agents and plugin.

If `nexus` is still not found, you do not need to edit `PATH` — this is equivalent:

```bash
npx @mohammad154/opencode-nexus@latest install
```

**3. Check that everything is in place:**

```bash
nexus doctor
```

**4. Restart OpenCode**, pick the **orchestrator** agent, and describe the change you want.

That is the normal path. The rest of this README is for setup details and scripts.

---

## Prerequisites

### Required

| Tool | Why |
|---|---|
| [Node.js](https://nodejs.org/) 20+ | CLI, Nexus Impact Engine, state machine, call estimator |
| Bash | Installer (`Git Bash` or WSL on Windows) |
| Git | Branches, worktrees, change evidence |
| [`jq`](https://jqlang.org/) | Merges `opencode.json` on install/uninstall |
| [OpenCode](https://opencode.ai/docs/installation/) | Host for agents, plugin, and models |

**`jq`**

```bash
# Ubuntu / Debian / WSL
sudo apt update && sudo apt install -y jq

# macOS
brew install jq

# Fedora / RHEL
sudo dnf install -y jq

# Windows
winget install jqlang.jq
```

```bash
jq --version
```

### Optional (recommended)

- `rg` ([ripgrep](https://github.com/BurntSushi/ripgrep)) and `fd` ([fd](https://github.com/sharkdp/fd)) speed up repository discovery.

```bash
# Ubuntu / Debian / WSL
sudo apt update && sudo apt install -y ripgrep fd-find
command -v fd >/dev/null || sudo ln -sf "$(command -v fdfind)" /usr/local/bin/fd

# macOS
brew install ripgrep fd

# Fedora / RHEL
sudo dnf install -y ripgrep fd-find
command -v fd >/dev/null || sudo ln -sf "$(command -v fdfind)" /usr/local/bin/fd

# Windows
winget install BurntSushi.ripgrep.MSVC
winget install sharkdp.fd
```

```bash
rg --version
fd --version
```

---

## Install

`npm install` never touches OpenCode config. Setup is always explicit: **`nexus install`**.

### Global CLI (recommended)

Install the `nexus` command once, then set up OpenCode:

```bash
npm install -g @mohammad154/opencode-nexus@latest
nexus install
nexus doctor
```

`npm install -g` never touches OpenCode config by itself. Always follow it with `nexus install`.

npm may install the binary under a custom prefix such as `~/.npm-global/bin`. After a global install, Nexus also links `nexus` and `opencode-nexus` into `~/.local/bin` so the command is available without extra PATH setup.

The same `nexus install` command **updates** an existing OpenCode setup.

Later:

```bash
npm update -g @mohammad154/opencode-nexus
nexus install
```

### From a local clone

```bash
./install.sh
```

The installer is idempotent — re-run `nexus install` or `./install.sh` to update.

If `~/.config/opencode/plugins/nexus.js` is a live symlink (for example, to a
checked-out hotfix), the installer preserves that local Nexus plugin and removes
the Nexus npm-plugin entry from `opencode.json`. This prevents OpenCode from
loading both the local copy and an older cached package. Restart OpenCode after
changing the link or running the installer.

Git clone fallback (if you are not using npm):

```bash
rm -rf /tmp/opencode-nexus &&
git clone --depth 1 https://github.com/mohammad154/opencode-nexus.git /tmp/opencode-nexus &&
cd /tmp/opencode-nexus &&
./install.sh &&
cd - >/dev/null &&
rm -rf /tmp/opencode-nexus
```

### What gets written

| Output | Location |
|---|---|
| Agents | `~/.config/opencode/agents/*.md` |
| Plugin + models | `~/.config/opencode/opencode.json` |
| Optional model overrides | `~/.config/opencode/nexus.models.json` (including `plan-advisor`) |

Canonical agent files: `orchestrator`, `implementer`, `reviewer`.

On Windows, set `OPENCODE_CONFIG_DIR` if your OpenCode config is not under `~/.config/opencode`.

### V4 migration

V5 installs only `orchestrator`, `implementer`, and `reviewer` as execution agents. It also ships the conditional, planning-only `plan-advisor`; this specialist is used only during planning, when the deterministic planning decision requires an independent challenge, and is never part of the execution loop. Every `nexus install` update automatically removes retired V4 agent configuration and files, including `blast-analyzer`, split reviewers, and `unified-reviewer`. Nexus Impact Engine (`nexus impact`) supplies the git, AST, and affected-test evidence those agents previously covered.

`--prune-optional-agents` remains available for migration scripts, but is normally unnecessary because pruning is automatic:

```bash
nexus install --prune-optional-agents
```

Verification steps and notes: [`.opencode/INSTALL.md`](.opencode/INSTALL.md).

---

## Use it

1. Open your project in OpenCode.
2. Select the **orchestrator** agent.
3. Describe the change (feature, bugfix, refactor). The orchestrator chooses planning depth, optionally obtains a read-only Plan Advisor challenge, runs the deterministic plan check, maps impact with the Nexus Impact Engine, then dispatches implementer and reviewer.

You usually do **not** need to run the scripts below by hand. They are the same gates the orchestrator uses.

### Workflow scripts (optional / debugging)

Initialize a run, optionally inspect advisory classification evidence, and estimate agent calls:

```bash
nexus project-init
nexus run init --run-id demo
nexus advance                           # run the deterministic chain to the next boundary
nexus advance --json                    # steps + prepared agent dispatch
nexus advance --dry-run                 # show the next deterministic step only
nexus trace                             # requirement/criterion coverage matrix
nexus trace --json                      # exit 3 while the run has not converged
nexus lane plan --max-concurrency 2     # units whose implementers may run concurrently
nexus lane start --unit unit-2          # isolated lane worktree for one unit
nexus lane join --unit unit-2           # rebase onto the parent tip and hand over
nexus classify --files 2 --lines 40 --class small-feature-with-tests --focused
nexus estimate --tasks 3
nexus project-profile --json            # advisory cached repo recon
nexus plan-check --json                 # diagnostic only
nexus run transition --to PLANNED --plan-check  # persist the passing gate
```

Impact analysis & baseline:

```bash
nexus impact --json
nexus baseline
nexus verify
nexus verify --baseline
```

State machine and handoff checks:

```bash
nexus run transition --to BRAINSTORMING
nexus run status
nexus run validate-handoff \
  --role implementer \
  --file .opencode/handoffs/<run>-implementer.json
```

V5 has one fixed workflow and one fixed roster—there is no profile selection. `nexus classify` is advisory; `nexus run classify --apply` records its evidence and can escalate a direct run to the standard pipeline, but it does not advance run state. A stale or uncertain analysis must be revalidated before the affected gate can pass. `nexus triage` (also run by `nexus run init`) selects **direct** execution only for compact-eligible work or a project with no test suite, and only in a workspace that is not already a git repository. Any existing git repository, including one with no commits, stays on the standard pipeline, and direct mode never seals, commits to, or edits the excludes or hooks of a user's repository. An unclassified request stays standard. Direct mode is single-agent: five-line session plan, no `PLAN.md`, no plan-advisor, no feature branch, no child Task agents, no orchestrator line cap, and no per-turn `nexus next` control-plane loop. The same session self-reviews only after the check fails twice or risk is HIGH, and final verification still runs before COMPLETED. `NEXUS_FAST_PATH=0` or `workflow.fastPath: false` keeps the full pipeline. Workspaces that are not already a git repository get a private `nexus-baseline` commit with a repo-local identity. Nexus deletes that `.git` only when the run finishes at `COMPLETED` or `FAILED`, and only if every commit after the baseline is a recorded `nexus-direct-edit` seal, HEAD is the last of them, and there are no other refs or worktrees. `nexus run cleanup` retries the same check. `nexus run init` requires Git on PATH so it can seal and verify edits.

Implementer handoffs use **schema_version `1.1`** and reviewer handoffs use **schema_version `1.2`** (shared envelope: `run_id`, `unit_or_task`, `agent`, `base_commit`, `created_at`). Planning-advisor handoffs use their dedicated schema. Legacy `1.0` / `0.9` handoffs migrate as `legacy_unverified` and cannot satisfy completion gates. Classification artifacts cannot authorize a state transition or bypass a required gate. Impact trust requires provider revalidation — a caller-supplied `trusted: true` label is not enough.

---

## How the workflow works

```text
request → brainstorm → plan advisor? → plan-check → (per unit) pre-impact → implement → VERIFYING → deterministic verify → unit review → final review → FINAL_VERIFYING → deterministic final verify → finish
                                                      │
                                                      └─ stale or blocked → reconcile
```

On the standard pipeline only the **implementer** writes production code. In direct mode the orchestrator is the sole editor (no line cap, no child agents). Nexus uses one fixed V5 roster:

- Every implementer dispatch requires fresh pre-impact evidence.
- Planning depth and the independent planning challenge are separate decisions. Nexus derives both from reported evidence: a `plan-advisor` call is required for any safety signal (public contract, security boundary, migration, destructive change, architectural choice, multi-subsystem work, HIGH/CRITICAL/UNKNOWN impact), for deep planning, for declared uncertainty, and whenever the evidence is too thin to judge — so a clear `standard` plan can legitimately spend zero advisor calls. The decision is persisted with reason codes; compact plans never spend one.
- `nexus run transition --to PLANNED --plan-check` runs the deterministic execution-unit DAG, acceptance/verification, decomposition-warning, and call-estimate gate and persists its passing report; standalone `nexus plan-check` is diagnostic.
- Every execution unit states `user_outcome`, `independently_shippable`, `review_boundary`, and `estimated_lines`; implementation steps remain inside the unit.
- The implementer runs targeted checks after internal steps. Nexus does not persist or authorize each step as a separate verification boundary: it runs deterministic `nexus verify` for the completed unit before dispatching one task reviewer.
- Every task receives a task-scoped review package and reviewer after verification. A review package is a deterministic *selection* (unit brief, acceptance, changed/production files, impact callers, sealed verification summary, focused hunks) and names the read-only command for anything it omits; the reviewer keeps full read-only git access.
- The reviewer **consumes** sealed deterministic verification instead of replaying it. It may still run a focused probe for a specific hypothesis the sealed evidence does not answer, declared in `adversarial_checks` with `hypothesis`, `command`, and `reason`. An `APPROVED` handoff that re-runs a sealed passing command and reports `PASS`, or declares a command without a hypothesis and reason, is rejected.
- A reviewer `REQUEST_CHANGES` is capped at one remediation round per execution unit, or two when impact risk is HIGH or CRITICAL (`NEXUS_MAX_REVIEW_ROUNDS`, `NEXUS_MAX_REVIEW_ROUNDS_HIGH`). Exhaustion or an agent-call-budget limit becomes `BLOCKED`, not another subagent dispatch. Subagent waits are bounded: plan-advisor 5 minutes, reviewer 10, implementer 20 (`budget_ms` in `nexus.models.json`, read by the plugin). A timeout is a run-scoped `TIMED_OUT` record in the protected state directory outside the project: skip the advisor, continue to final verification, or re-dispatch the implementer once. A timeout never skips final verification.
- After the final task, a final review package and reviewer examine the whole branch and its multi-unit integration before final verification. The package includes `Previous task review evidence`; the final reviewer can reuse a task result only when `review_evidence_bound: true`, `files_changed_after_review` is available, and the criterion's owning files are absent from that list, then focus on integration and later changes. This never skips the final or task review. A single-unit run may reuse its task review only with the explicit digest/HEAD-bound gate.
- Impact risk controls verification-ladder intensity; it does not select a workflow profile or change the review roster.
- `IMPLEMENTING → VERIFYING` and `FINAL_REVIEWING → FINAL_VERIFYING` are fast authorization transitions. They persist `verification_status: PENDING`; they do not execute tests.
- Run `nexus verify` in either verification state to measure fresh post-impact, discover the risk-based ladder, execute checks, and seal evidence. Only `verification_status: PASSED` authorizes the next review/completion transition. A timeout stays in the same state; use `nexus verify --resume`. An eligible current sealed check failure gets one automatic fresh-impact repair; unavailable, stale, dirty, and timeout evidence remains manual.
- Pass complete handoffs by file (`--implementer-handoff-file` or `--review-handoff-file`) rather than rebuilding partial JSON in the orchestrator.
- `nexus advance` runs every deterministic step the current state allows — plan-check, pre-impact, drift, the authorization transitions, `nexus verify`, the review package — then stops at the next boundary and returns the prepared agent dispatch. It executes state changes only through the same gates, consumes an agent handoff only when it is bound to the current authorization, and never writes a handoff, dispatches an agent, or retries a rejected gate.
- Acceptance criteria carry stable identity (`unit-1/AC1` plus a digest of their text), which the review package publishes. `COMPLETED` requires **convergence**: every planned execution unit has an approved task review, and every planned criterion has a passing acceptance result from it — so a planned unit cannot be silently abandoned. A plan may also declare `## Requirements` and map them to units with `covers:`; when it does, an unmapped requirement fails the `PLANNED` gate. `nexus trace` shows the matrix.
- Independent units can run in parallel without loosening anything. `nexus lane` opens an isolated worktree per unit for the **implementer only**; a unit joins a wave only when its dependencies are reviewed, its `allowed_files` is non-empty, and its scope is provably disjoint from every other lane and from the unit in flight. `nexus lane join` rebases the lane onto the parent tip, refuses a conflict or an out-of-scope diff instead of resolving it, and hands the parent an ordinary implementer handoff — so scope lock, verification, the per-unit task review, the final review, and convergence all run unchanged. Reviews are never parallelized, so the agent-call count is identical to a sequential run.
- Before implementation, Nexus snapshots trusted scope policy and orchestrator-owned `.opencode` runtime; unexpected changes block `VERIFYING` with `CONTROL_PLANE_TAMPERED` (handoffs remain writable).

Full policy: [`docs/workflow.md`](docs/workflow.md). Integrity details: [`docs/architecture.md`](docs/architecture.md#runtime-integrity-control-plane-and-policy-snapshots).

### Where files land

| Path | What |
|---|---|
| `.opencode/runs/<run-id>/state.json` | Durable state-machine state |
| `.opencode/runs/<run-id>/verification.json` | Durable per-step verification progress and sealed-evidence summary |
| `.opencode/CONTEXT.md` | Active run, branch, and verification context |
| `.opencode/plans/PLAN.md` | Plan: the semantic planning authority (units, criteria, optional requirements) |
| `.opencode/tasks/task-N.md` | Execution-unit views generated from PLAN.md |
| `.opencode/cache/project-profile.json` | Advisory cached project recon facts |
| `.opencode/handoffs/` | Implementer and reviewer results |
| `.opencode/impact/` | Impact analysis reports |
| `.opencode/lanes/<run-id>.json` | Parallel lane records (outside the protected control-plane tree) |
| `.opencode/worktrees/` | Isolated per-unit worktrees, including lanes |
| `.opencode/reconcile/` | Reconcile reports |
| `.opencode/memory/` + `reflections/LESSONS.md` | Outcome memory |

---

## Customize models

On first install, Nexus writes:

```text
~/.config/opencode/nexus.models.example.json
```

Copy it, edit the agent entries, then re-run install so they merge into `opencode.json`:

```bash
cp ~/.config/opencode/nexus.models.example.json ~/.config/opencode/nexus.models.json
# edit nexus.models.json
nexus install
```

The default implementer has `"steps": 64` and the reviewer has `"steps": 24`: finite ceilings on agentic tool iterations. At the ceiling OpenCode requests a text summary instead of allowing unbounded tool calls. Wall-clock budgets sit beside those models (`budget_ms`, or `NEXUS_PLAN_ADVISOR_BUDGET_MS`, `NEXUS_REVIEWER_BUDGET_MS`, and `NEXUS_IMPLEMENTER_BUDGET_MS`). You can set a different positive `steps` value in your `nexus.models.json` override when a unit demonstrably needs it.

One-off overrides (no file edit):

| Variable | Effect |
|---|---|
| `NEXUS_ORCHESTRATOR_MODEL` | Orchestrator model |
| `NEXUS_IMPLEMENTER_MODEL` | Implementer model |
| `NEXUS_REVIEWER_MODEL` | Reviewer model |
| `NEXUS_PLAN_ADVISOR_MODEL` | Planning-only advisor model; keep it different from the orchestrator model |
| `NEXUS_IMPLEMENTER_VARIANT` / `NEXUS_IMPLEMENTER_REASONING_EFFORT` | Implementer reasoning effort |
| `NEXUS_REVIEWER_VARIANT` / `NEXUS_REVIEWER_REASONING_EFFORT` | Reviewer reasoning effort |

Example:

```bash
NEXUS_IMPLEMENTER_MODEL=anthropic/claude-sonnet-4-20250514 nexus install
```

---

## Uninstall

The uninstall removes the complete Nexus installation footprint: agents, plugin
entries, Nexus permission rules, model files, local plugin overrides, OpenCode
package-cache copies, CLI shims, the injected shell PATH block, and installer
backups. It restores pre-existing OpenCode agent/config entries when installer
provenance is available, while preserving unrelated shared config and
project-local `.opencode/` workflow data.

```bash
nexus uninstall
npm uninstall -g @mohammad154/opencode-nexus
```

From a clone:

```bash
./uninstall.sh
# equivalent:
./install.sh --uninstall
```

Run `nexus uninstall` before removing the npm package. npm 7 and newer do not
run package uninstall lifecycle scripts, so `npm uninstall` alone can remove
the package files but cannot safely edit the shared OpenCode configuration.
If the command is no longer available, run
`npx @mohammad154/opencode-nexus@latest uninstall` first. If you only run
`nexus uninstall`, the package remains installed so the command can still be
used; remove the package separately when you are done.

---

## Verify / tests

```bash
nexus doctor
```

From a clone of this repo:

```bash
npm test
npm run test:install
```

`npm test` runs the Node test suites. `npm run test:install` runs installer isolation, retired-agent cleanup, and uninstall lifecycle checks. There are no separate build, lint, or typecheck scripts.

Reviewer quality has its own deterministic gate (also run in CI and before release):

```bash
nexus eval reviewer --json
```

Extra installer checks:

```bash
bash scripts/test-install-only.sh
bash scripts/test-optional-agents.sh
bash scripts/test-uninstall-lifecycle.sh
bash scripts/test-adapter-contract.sh
bash -n install.sh uninstall.sh scripts/test-install-only.sh \
  scripts/test-optional-agents.sh scripts/test-uninstall-lifecycle.sh \
  scripts/test-adapter-contract.sh
```

Confirm agents on disk:

```bash
ls ~/.config/opencode/agents/{orchestrator,implementer,reviewer,plan-advisor}.md
```

---

## Repository layout

```text
agents/          canonical execution + planning-only agent definitions
skills/          workflow skills, named nexus-* and permission-scoped per role
config/          fixed V5 workflow and model defaults
scripts/         impact, classify, state machine, plan-check, estimate, cleanup
schemas/         handoff, impact, and run-state JSON schemas
bin/nexus.js     npm CLI: install | update | uninstall | doctor
docs/workflow.md     V5 workflow reference
docs/releasing.md    maintainer release process (npm + GitHub)
install.sh       OpenCode installer
uninstall.sh     matching cleanup
```

---

## Further reading

- [`.opencode/INSTALL.md`](.opencode/INSTALL.md) — installer behavior and verification
- [`docs/workflow.md`](docs/workflow.md) — V5 gates, handoffs, and review policy
- [`docs/architecture.md`](docs/architecture.md) — evidence flow, scope, verification, runtime integrity
- [`docs/troubleshooting.md`](docs/troubleshooting.md) — common gate failures and recovery
- [`docs/releasing.md`](docs/releasing.md) — publishing a new `4.x.y` release (maintainers)
- [`docs/compatibility-v3.md`](docs/compatibility-v3.md) — legacy V3 migration notes
- [`skills/nexus-using-nexus/SKILL.md`](skills/nexus-using-nexus/SKILL.md) — how the orchestrator routes skills
- [OpenCode installation](https://opencode.ai/docs/installation/)

---

## License

[MIT](LICENSE)
