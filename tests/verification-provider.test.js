import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { spawnSync } from "node:child_process";
import {
  createVerificationProvider,
  resolveVerificationTimeouts,
  resolveExecutable,
  runStep,
} from "../scripts/lib/providers/verification-provider.js";
import { verifySealedArtifact } from "../scripts/lib/artifact-seal.js";
import { discoverVerification } from "../scripts/lib/verification/discover.js";

function writeFixtureFile(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "fixture");
}

function windowsFixtureOptions(root, binPath) {
  return {
    platform: "win32",
    cwd: root,
    env: {
      // Windows environment names are case-insensitive.
      Path: `${binPath};${path.join(root, "secondary-bin")}`,
      pathext: ".cmd;.exe;.bat",
    },
    // Use the host path implementation so this fixture runs on POSIX too.
    pathModule: path,
  };
}

test("resolveExecutable resolves Windows PATH/PATHEXT commands portably", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-executable-"));
  const bin = path.join(tmp, "bin");
  const secondaryBin = path.join(tmp, "secondary-bin");
  try {
    writeFixtureFile(path.join(bin, "npm.cmd"));
    writeFixtureFile(path.join(bin, "npm.exe"));
    writeFixtureFile(path.join(bin, "npm.bat"));
    writeFixtureFile(path.join(secondaryBin, "pnpm.bat"));
    const options = windowsFixtureOptions(tmp, bin);

    assert.equal(resolveExecutable("npm", options), path.join(bin, "npm.cmd"));
    assert.equal(resolveExecutable("pnpm", options), path.join(secondaryBin, "pnpm.bat"));
    assert.equal(resolveExecutable("npm.exe", options), path.join(bin, "npm.exe"));
    assert.equal(
      resolveExecutable(path.join(bin, "npm"), options),
      path.join(bin, "npm.cmd"),
    );
    assert.equal(
      resolveExecutable(path.join(bin, "npm.cmd"), options),
      path.join(bin, "npm.cmd"),
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("resolveExecutable leaves POSIX commands unchanged", () => {
  assert.equal(
    resolveExecutable("npm", {
      platform: "linux",
      env: { PATH: "/fixture/bin" },
    }),
    "npm",
  );
});

test("resolveExecutable handles Windows-qualified paths through an injected file probe", () => {
  const existing = new Set(["C:\\tools\\npm.cmd"]);
  const options = {
    platform: "win32",
    cwd: "C:\\worktree",
    env: { PATH: "C:\\other", PATHEXT: ".cmd;.exe;.bat" },
    pathModule: path.win32,
    isFile: (candidate) => existing.has(candidate),
  };

  assert.equal(
    resolveExecutable("C:\\tools\\npm", options),
    "C:\\tools\\npm.cmd",
  );
  assert.equal(
    resolveExecutable("C:\\tools\\npm.cmd", options),
    "C:\\tools\\npm.cmd",
  );
});

test("runStep wraps resolved Windows batch shims through cmd.exe", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-run-step-"));
  const bin = path.join(tmp, "bin");
  const commandPath = path.join(bin, "npm.cmd");
  try {
    writeFixtureFile(commandPath);
    const options = windowsFixtureOptions(tmp, bin);
    let invocation;
    const result = runStep(
      { command: "npm", args: ["test"] },
      tmp,
      1000,
      {
        ...options,
        env: { ...options.env, ComSpec: "C:\\Windows\\System32\\cmd.exe" },
        spawnSync(command, args, spawnOptions) {
          invocation = { command, args, spawnOptions };
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    );

    assert.equal(result.status, 0);
    assert.equal(invocation.command, "C:\\Windows\\System32\\cmd.exe");
    assert.deepEqual(invocation.args, ["/d", "/s", "/c", `${commandPath} test`]);
    assert.equal(invocation.spawnOptions.shell, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("verification fails closed when zero executable checks exist", () => {
  const prov = createVerificationProvider();
  const res = prov.run({ plan: { steps: [] } });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.code, "VERIFICATION_UNAVAILABLE");
});

test("verification fails closed when all steps are UNAVAILABLE", () => {
  const prov = createVerificationProvider();
  const res = prov.run({
    plan: {
      steps: [
        { id: "s1", status: "UNAVAILABLE", command: "foo", args: [] },
      ],
    },
  });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.code, "VERIFICATION_UNAVAILABLE");
});

test("verification succeeds when at least one check passes and others are UNAVAILABLE", () => {
  const prov = createVerificationProvider();
  const res = prov.run({
    plan: {
      steps: [
        { id: "s1", status: "UNAVAILABLE", command: "foo", args: [] },
        { id: "s2", command: process.execPath, args: ["-e", "process.exit(0)"] },
      ],
    },
  });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.code, undefined);
  assert.strictEqual(res.results.length, 2);
});

test("verification fails when a spawn-missing check is mixed with a passing check", () => {
  const prov = createVerificationProvider();
  const res = prov.run({
    plan: {
      steps: [
        { id: "lint", command: "definitely-not-a-nexus-binary", args: ["."], kind: "lint" },
        { id: "test", command: process.execPath, args: ["-e", "process.exit(0)"], kind: "test" },
      ],
    },
  });
  assert.equal(res.ok, false);
  const lint = res.results.find((r) => r.id === "lint");
  assert.equal(lint.status, "FAILED");
  assert.equal(lint.pass, false);
  assert.equal(lint.exit_code, null);
});

test("verifyTdd fails closed when a runner reports status 0 with a spawn error", () => {
  const prov = createVerificationProvider();
  const tddReport = prov.verifyTdd({
    base_commit: "base",
    implementer_commit: "impl",
    command: ["npm", "test"],
    runner(_step, _worktree, _commit, phase) {
      if (phase === "red") return { status: 1, stdout: "FAIL", stderr: "" };
      return {
        status: 0,
        error: Object.assign(new Error("runner could not start process"), { code: "EIO" }),
        stdout: "",
        stderr: "",
      };
    },
  });

  assert.equal(tddReport.ok, false);
  assert.equal(tddReport.green.exit_code, 1);
  assert.equal(tddReport.green.error_code, "EIO");
  assert.match(tddReport.green.error_message, /could not start process/i);
  assert.match(tddReport.green.stderr_tail, /could not start process/i);
  assert.match(tddReport.artifact_digest, /^sha256:/);
  assert.equal(verifySealedArtifact(tddReport), true);
});

test("verification fails when an executed check fails", () => {
  const prov = createVerificationProvider();
  const res = prov.run({
    plan: {
      steps: [
        { id: "s1", command: process.execPath, args: ["-e", "process.exit(1)"] },
      ],
    },
  });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.code, undefined);
});

test("baseline reports persistence failure when its path contains a symlink", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-baseline-provider-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-baseline-provider-outside-"));
  try {
    const runDir = path.join(root, ".opencode", "runs", "provider-run");
    fs.mkdirSync(runDir, { recursive: true });
    fs.symlinkSync(path.join(outside, "baseline.json"), path.join(runDir, "baseline.json"));

    const baseline = createVerificationProvider().baseline({
      worktree: root,
      runId: "provider-run",
      commit: "commit",
    });

    assert.equal(baseline.ok, false);
    assert.equal(baseline.persist_error, "symlink_component");
    assert.equal(verifySealedArtifact(baseline), true);
    assert.equal(fs.existsSync(path.join(outside, "baseline.json")), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("verification timeouts are configurable and a timed-out step fails closed", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-verif-timeout-"));
  const oldTimeout = process.env.NEXUS_VERIFY_TIMEOUT_TEST;
  try {
    fs.mkdirSync(path.join(tmp, ".opencode", "config"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, ".opencode", "config", "workflow.json"),
      JSON.stringify({ verificationTimeouts: { fullTest: 0.08, build: 12 } }),
    );
    process.env.NEXUS_VERIFY_TIMEOUT_TEST = "0.05";
    const resolved = resolveVerificationTimeouts(tmp);
    assert.equal(resolved.fullTest, 50, "environment override wins over project config");
    assert.equal(resolved.build, 12000, "project config overrides package default");

    const provider = createVerificationProvider({ timeouts: { fullTest: 0.05 } });
    const result = provider.run({
      worktree: tmp,
      plan: {
        steps: [
          {
            id: "test",
            command: process.execPath,
            args: ["-e", "setTimeout(() => {}, 1000)"],
            kind: "test",
          },
        ],
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.timed_out, true);
    assert.equal(result.results[0].status, "TIMED_OUT");
    assert.equal(result.results[0].timed_out, true);
  } finally {
    if (oldTimeout == null) delete process.env.NEXUS_VERIFY_TIMEOUT_TEST;
    else process.env.NEXUS_VERIFY_TIMEOUT_TEST = oldTimeout;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("discoverVerification filters steps based on risk ladder", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-verif-discover-"));
  try {
    fs.writeFileSync(
      path.join(tmp, "package.json"),
      JSON.stringify({
        name: "test-pkg",
        scripts: {
          test: "node --test",
          lint: "eslint .",
          typecheck: "tsc --noEmit",
          build: "tsc",
        },
      }),
    );
    fs.writeFileSync(path.join(tmp, "test.js"), "// test");

    // LOW risk with executable targeted evidence: related tests + lint only.
    // The full suite is not repeated over the same code.
    const lowPlan = discoverVerification(tmp, {
      risk: "LOW",
      related_tests: ["test.js"],
    });
    const lowIds = lowPlan.steps.map((s) => s.id);
    assert.ok(lowIds.includes("lint"));
    assert.ok(lowIds.includes("related:test.js"));
    assert.ok(
      !lowIds.includes("test"),
      "LOW with targeted evidence does not also run the full suite",
    );
    assert.ok(!lowIds.includes("typecheck"));
    assert.ok(!lowIds.includes("build"));
    assert.equal(lowPlan.ladder.targeted_evidence, true);
    assert.equal(lowPlan.ladder.skipped_full_tests, true);
    assert.deepEqual(lowPlan.ladder.forcing_reasons, []);

    // LOW risk without targeted evidence falls back to the full suite so a
    // project defining only `npm test` still gets real verification.
    const lowFallback = discoverVerification(tmp, {
      risk: "LOW",
      related_tests: [],
    });
    const lowFallbackIds = lowFallback.steps.map((s) => s.id);
    assert.ok(
      lowFallbackIds.includes("test"),
      "LOW without targeted evidence falls back to the full suite",
    );
    assert.deepEqual(lowFallback.ladder.fallback_reasons, ["no_targeted_evidence"]);

    // Explicit forcing conditions still require the full suite at LOW.
    for (const [label, forcing] of [
      ["low confidence", { confidence: 0.4 }],
      ["public contract", { public_contract: true }],
      ["scope escalation", { scope_escalated: true }],
      ["baseline requirement", { baseline_required: true }],
      ["explicit policy", { force_full_tests: true }],
      ["incomplete analysis", { analysis_complete: false }],
    ]) {
      const forced = discoverVerification(tmp, {
        risk: "LOW",
        related_tests: ["test.js"],
        ...forcing,
      });
      assert.ok(
        forced.steps.map((s) => s.id).includes("test"),
        `LOW still runs the full suite for ${label}`,
      );
      assert.ok(forced.ladder.forcing_reasons.length > 0);
    }

    // MEDIUM risk: related_tests, lint, typecheck, full_tests (no build)
    const medPlan = discoverVerification(tmp, {
      risk: "MEDIUM",
      related_tests: ["test.js"],
    });
    const medIds = medPlan.steps.map((s) => s.id);
    assert.ok(medIds.includes("lint"));
    assert.ok(medIds.includes("typecheck"));
    assert.ok(medIds.includes("related:test.js"));
    assert.ok(medIds.includes("test"), "MEDIUM keeps full_tests as safety net");
    assert.ok(!medIds.includes("build"));

    // HIGH risk: full_tests, related_tests, lint, typecheck, build
    const highPlan = discoverVerification(tmp, {
      risk: "HIGH",
      related_tests: ["test.js"],
    });
    const highIds = highPlan.steps.map((s) => s.id);
    assert.ok(highIds.includes("test"));
    assert.ok(highIds.includes("lint"));
    assert.ok(highIds.includes("typecheck"));
    assert.ok(highIds.includes("build"));
    assert.ok(highIds.includes("related:test.js"));

    // CRITICAL risk: full_tests, related_tests, lint, typecheck, build
    const critPlan = discoverVerification(tmp, {
      risk: "CRITICAL",
      related_tests: ["test.js"],
    });
    const critIds = critPlan.steps.map((s) => s.id);
    assert.ok(critIds.includes("test"));
    assert.ok(critIds.includes("lint"));
    assert.ok(critIds.includes("typecheck"));
    assert.ok(critIds.includes("build"));
    assert.ok(critIds.includes("related:test.js"));

    // Default without risk: all discovered package.json steps present
    const defaultPlan = discoverVerification(tmp, {
      related_tests: ["test.js"],
    });
    const defIds = defaultPlan.steps.map((s) => s.id);
    assert.ok(defIds.includes("test"));
    assert.ok(defIds.includes("lint"));
    assert.ok(defIds.includes("typecheck"));
    assert.ok(defIds.includes("build"));
    assert.ok(defIds.includes("related:test.js"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
test("a lint pass cannot satisfy a required full suite", (t) => {
  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-required-suite-"));
  t.after(() => fs.rmSync(worktree, { recursive: true, force: true }));
  fs.writeFileSync(path.join(worktree, "app.js"), "const n = 1;\n");
  fs.writeFileSync(path.join(worktree, "package.json"), JSON.stringify({
    scripts: { lint: "node --check app.js" },
  }));
  const result = createVerificationProvider().run({ worktree, risk: "HIGH" });
  assert.equal(result.plan.ladder.require_full, true);
  assert.ok(result.results.some((step) => step.id === "lint" && step.pass));
  assert.equal(result.ok, false);
  assert.equal(result.code, "REQUIRED_FULL_SUITE_UNAVAILABLE");
});

test("Go targeted verification runs each validated package once", (t) => {
  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-go-target-"));
  t.after(() => fs.rmSync(worktree, { recursive: true, force: true }));
  fs.mkdirSync(path.join(worktree, "pkg"));
  fs.writeFileSync(path.join(worktree, "go.mod"), "module example.org/nexus\n\ngo 1.18\n");
  const targets = ["pkg/first_test.go", "pkg/second_test.go"];
  for (const [i, target] of targets.entries()) {
    fs.writeFileSync(path.join(worktree, target), `package pkg\nimport "testing"\nfunc TestCase${i}(t *testing.T) {}\n`);
  }
  const provider = createVerificationProvider();
  const plan = provider.discover({ worktree, risk: "LOW", related_tests: targets });
  const targeted = plan.steps.filter((step) => step.kind === "targeted-test");
  assert.equal(targeted.length, 1);
  assert.deepEqual(targeted[0].args, ["test", "./pkg"]);
  if (spawnSync("go", ["version"]).status === 0) {
    const result = provider.run({ worktree, plan });
    assert.equal(result.ok, true, JSON.stringify(result.results));
    assert.deepEqual(result.results.filter((step) => step.id.startsWith("related:"))
      .map((step) => step.argv), [["go", "test", "./pkg"]]);
  }
});
