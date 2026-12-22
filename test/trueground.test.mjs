import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  SUPPORTED_HOSTS,
  detectEnvironment,
  installHost,
  recommendCrossVendorPanel,
  recommendModels,
  resolveInvocationSpec,
  setupTrueground,
  uninstallHost,
  uninstallTrueground
} from "../src/adapters.mjs";
import {
  CATALOG_DATE,
  hydrateModelCatalog,
  inferVendor,
  parseCodexModelsCache,
  parseCursorModelsOutput,
  parseGeminiListModelsOutput,
  parseOpencodeModelsOutput,
  parseOverseerList,
  parsePiListModelsOutput
} from "../src/catalog.mjs";
import { getConfigPath, loadConfig, resetConfig, saveConfig, setConfigKey } from "../src/config.mjs";
import {
  evaluateStopSignificance,
  formatBlockReason,
  handleStopHook,
  handleUserPromptHook,
  isSystemWrapperPrompt,
  isTrivialReadOnlyCommand,
  shouldBypassHooks
} from "../src/hooks.mjs";
import { recordOwnerIntentEvent } from "../src/intent.mjs";
import { handleMcpRequest } from "../src/mcp.mjs";
import { recordLivingDecision, retireAxiom, upsertAxiom, upsertHypothesis } from "../src/ontology.mjs";
import { runReview } from "../src/review.mjs";
import { createRuntime } from "../src/runtime.mjs";
import { loadProject, mutateProject } from "../src/store.mjs";
import { runDecisionWatches } from "../src/watch.mjs";
import { createUiServer } from "../ui/server.mjs";

const CLI_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "trueground.mjs");

function makeTmpDir(prefix = "tg-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function baseInvestigate(overrides = {}) {
  return {
    verdict: "clear",
    summary: "All claims verified against workspace.",
    opportunity: "",
    retract_alert_ids: [],
    objection: {
      category: "none",
      impact: "none",
      is_factual_error: false,
      scope: "project",
      threatened_purpose: "",
      claim: "",
      anchor: "",
      best_defense: "",
      reason: "",
      next_check: "",
      evidence: []
    },
    ontology_updates: {
      new_axioms: [],
      retire_axioms: [],
      new_hypotheses: [],
      update_hypotheses: [],
      check_updates: [],
      reconsider_decisions: [],
      intent_updates: [],
      new_decisions: [],
      research_notes: []
    },
    ...overrides
  };
}

function baseVerify(overrides = {}) {
  return {
    relation: "supports_builder",
    reason: "Confirmed by independent read-only check.",
    remaining_unknown: "",
    missed_material_issue: false,
    missed_reason: "",
    confirmed_passed_check_ids: [],
    verified_evidence: [],
    counter_evidence: [],
    ...overrides
  };
}

test("1. Layered config (global -> local -> env) + typed get/set/reset + prototype guard", () => {
  const tmp = makeTmpDir();
  const stateDir = path.join(tmp, ".trueground");
  try {
    setConfigKey(stateDir, "reviewer.provider", "claude");
    setConfigKey(stateDir, "reviewer.model", "opus");
    setConfigKey(stateDir, "reviewer.web", "false");
    setConfigKey(stateDir, "verifier.enabled", "true");
    setConfigKey(stateDir, "hooks.block_on_minor", "true");

    const cfg = loadConfig(stateDir, { layered: false, includeEnv: false });
    assert.equal(getConfigPath(cfg, "reviewer.provider"), "claude");
    assert.equal(getConfigPath(cfg, "reviewer.model"), "opus");
    assert.equal(getConfigPath(cfg, "reviewer.web"), false);
    assert.equal(getConfigPath(cfg, "hooks.block_on_minor"), true);

    assert.throws(() => setConfigKey(stateDir, "__proto__.polluted", "true"), { code: "INVALID_CONFIG_KEY" });
    assert.throws(() => setConfigKey(stateDir, "reviewer.provider", "evil_shell"), { code: "INVALID_CONFIG" });

    const prev = process.env.TRUEGROUND_REVIEWER_MODEL;
    process.env.TRUEGROUND_REVIEWER_MODEL = "env-override-model";
    try {
      const envCfg = loadConfig(stateDir, { layered: false, includeEnv: true });
      assert.equal(envCfg.reviewer.model, "env-override-model");
    } finally {
      if (prev === undefined) delete process.env.TRUEGROUND_REVIEWER_MODEL;
      else process.env.TRUEGROUND_REVIEWER_MODEL = prev;
    }

    const reset = resetConfig(stateDir);
    assert.equal(reset.reviewer.provider, "codex");
    assert.equal(reset.reviewer.web, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("2. Multi-provider runtime + dynamic model selection via MCP & owner override policy", () => {
  const tmp = makeTmpDir();
  const stateDir = path.join(tmp, ".trueground");
  try {
    assert.throws(() => createRuntime({ reviewerProvider: "bash" }), { code: "INVALID_PROVIDER" });
    const rtDisabledVer = createRuntime({ reviewerProvider: "claude", reviewerModel: "opus", verifierEnabled: false });
    assert.equal(rtDisabledVer.reviewerId, "claude");
    assert.equal(rtDisabledVer.verifierId, null);

    // Default policy allows agent to pick Codex Astra for a review even when config default is Claude!
    saveConfig(stateDir, (cur) => ({
      ...cur,
      reviewer: { ...cur.reviewer, provider: "claude", model: "sonnet" },
      verifier: { ...cur.verifier, provider: "claude", model: "opus", enabled: true },
      policy: { allow_agent_model_override: true, allow_agent_web_override: true }
    }));

    const fake = (step) => (step === "investigate" ? baseInvestigate() : step === "verify" ? baseVerify() : { recommendation: "check", alternative: "alt", would_change_if: "x", key_assumptions: [], questions_to_test: [] });
    const res1 = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "trueground_review",
          arguments: {
            goal: "Choose architecture",
            proposal: "Use SQLite locally.",
            reviewer_provider: "codex",
            reviewer_model: "gpt-6.3-astra",
            verifier_provider: "claude",
            verifier_model: "opus"
          }
        }
      },
      { stateDir, fakeHandler: fake }
    );
    const parsed1 = JSON.parse(res1.result.content[0].text);
    assert.equal(parsed1.reviewer, "codex:gpt-6.3-astra");

    // When owner disables allow_agent_model_override, configured defaults win!
    setConfigKey(stateDir, "policy.allow_agent_model_override", "false");
    const res2 = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "trueground_review",
          arguments: {
            goal: "Choose architecture",
            proposal: "Use SQLite locally.",
            reviewer_provider: "codex",
            reviewer_model: "gpt-6.3-astra"
          }
        }
      },
      { stateDir, fakeHandler: fake }
    );
    const parsed2 = JSON.parse(res2.result.content[0].text);
    assert.equal(parsed2.reviewer, "claude:sonnet");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("3. Universal host adapters: global & local, hooks+mcp / prompt+mcp / mcp, idempotency & clean uninstall", () => {
  const tmp = makeTmpDir();
  const fakeHome = path.join(tmp, "home");
  const fakeRepo = path.join(tmp, "repo");
  fs.mkdirSync(path.join(fakeHome, ".claude"), { recursive: true });
  fs.mkdirSync(path.join(fakeHome, ".codex"), { recursive: true });
  fs.mkdirSync(path.join(fakeRepo, ".git"), { recursive: true });

  // Seed existing unrelated user hooks, MCP servers, TOML, and CLAUDE.md/AGENTS.md to verify zero clobbering!
  fs.writeFileSync(
    path.join(fakeHome, ".claude", "settings.json"),
    JSON.stringify({
      hooks: {
        SessionStart: [{ hooks: [{ type: "command", command: "echo keep-me" }] }],
        Stop: [
          {
            hooks: [
              { type: "command", command: "echo keep-sibling" },
              { type: "command", command: 'node "C:/old/steelman-v3/bin/steelman.mjs" hook stop' }
            ]
          }
        ]
      }
    }),
    "utf8"
  );
  fs.writeFileSync(path.join(fakeHome, ".codex", "config.toml"), 'model = "gpt-6.3-astra"\n', "utf8");
  fs.writeFileSync(path.join(fakeRepo, "AGENTS.md"), "# Existing Repo Instructions\nKeep this untouched.\n", "utf8");

  try {
    // Global Claude hooks+mcp with cleanLegacy=true removes old steelman hook while preserving keep-sibling & SessionStart!
    const gSetup = setupTrueground({
      cliPath: CLI_PATH,
      scope: "global",
      mode: "hooks+mcp",
      hosts: ["claude", "codex"],
      cwd: fakeRepo,
      homeDir: fakeHome,
      reviewer: { provider: "codex", model: "gpt-6.3-astra", reasoning_effort: "medium", web: true },
      verifier: { provider: "claude", model: null, enabled: true },
      cleanLegacy: true
    });
    assert.equal(gSetup.scope, "global");

    const claudeSettings = JSON.parse(fs.readFileSync(path.join(fakeHome, ".claude", "settings.json"), "utf8"));
    assert.equal(claudeSettings.hooks.SessionStart[0].hooks[0].command, "echo keep-me");
    const stopCmds = claudeSettings.hooks.Stop.flatMap((g) => g.hooks.map((h) => h.command));
    assert.ok(stopCmds.includes("echo keep-sibling"));
    assert.ok(!stopCmds.some((c) => c.includes("steelman")));
    assert.ok(stopCmds.some((c) => c.includes("trueground.mjs") && c.includes("hook stop")));

    const claudeMcp = JSON.parse(fs.readFileSync(path.join(fakeHome, ".claude.json"), "utf8"));
    assert.equal(claudeMcp.mcpServers.trueground.command, "node");

    const codexToml = fs.readFileSync(path.join(fakeHome, ".codex", "config.toml"), "utf8");
    assert.ok(codexToml.includes('model = "gpt-6.3-astra"'));
    assert.ok(codexToml.includes("[mcp_servers.trueground]"));

    // Idempotent re-run must not duplicate blocks or hooks!
    setupTrueground({
      cliPath: CLI_PATH,
      scope: "global",
      mode: "hooks+mcp",
      hosts: ["claude", "codex"],
      cwd: fakeRepo,
      homeDir: fakeHome,
      reviewer: { provider: "codex", model: "gpt-6.3-astra" },
      verifier: { provider: "claude", enabled: true }
    });
    const codexToml2 = fs.readFileSync(path.join(fakeHome, ".codex", "config.toml"), "utf8");
    assert.equal(codexToml2.match(/\[mcp_servers\.trueground\]/g).length, 1);

    // Local setup across all remaining hosts in prompt+mcp mode!
    const lSetup = setupTrueground({
      cliPath: CLI_PATH,
      scope: "local",
      mode: "prompt+mcp",
      hosts: ["gemini", "cursor", "antigravity", "opencode", "copilot"],
      cwd: fakeRepo,
      homeDir: fakeHome,
      reviewer: { provider: "claude", model: "opus" },
      verifier: { provider: "gemini", enabled: true }
    });
    assert.equal(lSetup.state_dir, path.join(fakeRepo, ".trueground"));
    assert.ok(fs.existsSync(path.join(fakeRepo, ".gemini", "settings.json")));
    assert.ok(fs.existsSync(path.join(fakeRepo, ".cursor", "rules", "trueground.mdc")));
    assert.ok(fs.existsSync(path.join(fakeRepo, "opencode.json")));
    assert.ok(fs.existsSync(path.join(fakeRepo, ".github", "copilot-instructions.md")));
    assert.ok(fs.readFileSync(path.join(fakeRepo, "AGENTS.md"), "utf8").includes("<!-- trueground:start -->"));

    // Clean uninstall removes ONLY Trueground entries and restores original user content!
    uninstallTrueground({ scope: "global", cwd: fakeRepo, homeDir: fakeHome });
    uninstallTrueground({ scope: "local", cwd: fakeRepo, homeDir: fakeHome });

    const claudeAfter = JSON.parse(fs.readFileSync(path.join(fakeHome, ".claude", "settings.json"), "utf8"));
    assert.equal(claudeAfter.hooks.SessionStart[0].hooks[0].command, "echo keep-me");
    const stopAfter = claudeAfter.hooks.Stop.flatMap((g) => g.hooks.map((h) => h.command));
    assert.deepEqual(stopAfter, ["echo keep-sibling"]);

    const codexAfter = fs.readFileSync(path.join(fakeHome, ".codex", "config.toml"), "utf8").trim();
    assert.equal(codexAfter, 'model = "gpt-6.3-astra"');

    const agentsAfter = fs.readFileSync(path.join(fakeRepo, "AGENTS.md"), "utf8").trim();
    assert.equal(agentsAfter, "# Existing Repo Instructions\nKeep this untouched.");
    assert.equal(fs.existsSync(path.join(fakeRepo, ".cursor", "rules", "trueground.mdc")), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("4. Cross-model & single-provider detection recommendations", () => {
  const cross = recommendModels({ claude: { available: true }, codex: { available: true } }, "claude");
  assert.equal(cross.reviewer.provider, "codex");
  assert.equal(cross.verifier.provider, "claude");

  const reverse = recommendModels({ claude: { available: true }, codex: { available: true } }, "codex");
  assert.equal(reverse.reviewer.provider, "claude");
  assert.equal(reverse.verifier.provider, "codex");

  const claudeOnly = recommendModels({ claude: { available: true }, codex: { available: false } }, "claude");
  assert.equal(claudeOnly.reviewer.provider, "claude");
  assert.equal(claudeOnly.verifier.provider, "claude");

  const apiOnly = recommendModels({ "openai-compatible": { available: true } }, "cursor");
  assert.equal(apiOnly.reviewer.provider, "openai-compatible");

  const tmp = makeTmpDir();
  try {
    const env = detectEnvironment({
      cwd: tmp,
      homeDir: tmp,
      providersOverride: { claude: { available: true, version: "2.1" }, codex: { available: true, version: "0.177" } }
    });
    assert.ok(env.recommended.command.includes("trueground setup --non-interactive"));
    assert.equal(env.recommended.reviewer.provider, "codex");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("5. Owner intent authority, pivot auto-withdrawal, and factual error survival", () => {
  const tmp = makeTmpDir();
  const stateDir = path.join(tmp, ".trueground");
  try {
    mutateProject(stateDir, "p1", (doc) => {
      recordOwnerIntentEvent(doc, {
        operation: "establish",
        purpose: "sell_product",
        purposeKind: "sell",
        ownerQuote: "We are building this to sell to enterprise teams."
      });
    });

    const r1 = runReview({
      stateDir,
      projectId: "p1",
      goal: "Ship MVP",
      proposal: "Skip billing and auth for launch.",
      phase: "deciding",
      fakeHandler: (step) => {
        if (step === "investigate") {
          return baseInvestigate({
            verdict: "challenge",
            summary: "Missing billing threatens sell_product.",
            objection: {
              category: "scope_drift",
              impact: "material",
              is_factual_error: false,
              scope: "project",
              threatened_purpose: "sell_product",
              claim: "No billing implemented",
              anchor: "proposal",
              best_defense: "Faster prototype",
              reason: "Cannot sell without billing.",
              next_check: "Confirm commercial scope",
              evidence: [{ locator: "src/app.js:1", quote: "no billing", origin: "workspace_observed", source_family: "file:src/app.js", scope: "project" }]
            }
          });
        }
        if (step === "verify") return baseVerify({ relation: "supports_objection" });
        return { recommendation: "check", alternative: "alt", would_change_if: "pivot", key_assumptions: [], questions_to_test: [] };
      }
    });
    assert.equal(r1.route, "nudge_issued");
    assert.equal(loadProject(stateDir, "p1").inbox.filter((i) => i.status === "open").length, 1);

    // Owner pivots to have_fun -> non-factual commercial alert withdraws automatically!
    const { result: piv } = mutateProject(stateDir, "p1", (doc) =>
      recordOwnerIntentEvent(doc, {
        operation: "pivot",
        purpose: "weekend_fun",
        purposeKind: "have_fun",
        ownerQuote: "Actually forget selling, this is just a weekend fun build."
      })
    );
    assert.equal(piv.withdrawn_alerts.length, 1);

    // Genuine factual error still triggers even after pivot to have_fun!
    const r2 = runReview({
      stateDir,
      projectId: "p1",
      goal: "Check math",
      proposal: "Reduction is 107.94%.",
      phase: "deciding",
      fakeHandler: (step) => {
        if (step === "investigate") {
          return baseInvestigate({
            verdict: "challenge",
            summary: "Impossible percentage.",
            objection: {
              category: "factual_error",
              impact: "material",
              is_factual_error: true,
              scope: "project",
              threatened_purpose: "sell_product",
              claim: "Reduction exceeds 100%",
              anchor: "math.js:4",
              best_defense: "Typo",
              reason: "Percentage reduction cannot exceed 100%.",
              next_check: "Fix formula",
              evidence: [{ locator: "math.js:4", quote: "reduction = 107.94", origin: "workspace_observed", source_family: "file:math.js", scope: "project" }]
            }
          });
        }
        if (step === "verify") return baseVerify({ relation: "supports_objection" });
        return { recommendation: "check", alternative: "alt", would_change_if: "x", key_assumptions: [], questions_to_test: [] };
      }
    });
    assert.equal(r2.route, "nudge_issued");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("6. ATMS premise propagation, hypothesis falsification, and artifact-bound persistent check clearance", () => {
  const tmp = makeTmpDir();
  const stateDir = path.join(tmp, ".trueground");
  try {
    let ax1, ax2, decAll, decAny;
    mutateProject(stateDir, "p2", (doc) => {
      ax1 = upsertAxiom(doc, {
        statement: "Vendor costs $0.06/min",
        subject: "vendor_price",
        scope: "global",
        evidence: [{ locator: "https://vendor.example/pricing", quote: "$0.06 per minute", origin: "public_primary", scope: "global" }],
        verifiedBy: "reviewer"
      }).axiom;
      ax2 = upsertAxiom(doc, {
        statement: "Self-hosting takes 1 day",
        subject: "self_host_effort",
        scope: "project",
        evidence: [{ locator: "ops/plan.md:2", quote: "1 day setup", origin: "workspace_observed", scope: "project" }],
        verifiedBy: "reviewer"
      }).axiom;
      decAll = recordLivingDecision(doc, {
        title: "Self-host voice",
        goal: "Keep cost low",
        choice: "Self-host",
        premiseIds: [ax1.id, ax2.id],
        supportRule: "all_required",
        wouldReconsiderIf: "Vendor drops below $0.04/min",
        ownerApproved: true
      });
      decAny = recordLivingDecision(doc, {
        title: "Keep fallback option",
        goal: "Redundancy",
        choice: "Dual path",
        premiseIds: [ax1.id, ax2.id],
        supportRule: "any_sufficient",
        wouldReconsiderIf: "Both premises fail",
        ownerApproved: true
      });
    });

    // Retire ax1 -> decAll reopens, decAny stays active because ax2 is still healthy!
    mutateProject(stateDir, "p2", (doc) => {
      const ret = retireAxiom(doc, {
        id: ax1.id,
        reason: "Price dropped to $0.03/min",
        replacementStatement: "Vendor costs $0.03/min",
        evidence: [{ locator: "https://vendor.example/pricing", quote: "$0.03 per minute", origin: "public_primary", scope: "global" }],
        verifiedBy: "watch_live"
      });
      assert.deepEqual(ret.affected_decisions, [decAll.id]);
    });

    const docAfter = loadProject(stateDir, "p2");
    assert.equal(docAfter.ontology.decisions.find((d) => d.id === decAll.id).status, "reconsider");
    assert.equal(docAfter.ontology.decisions.find((d) => d.id === decAny.id).status, "active");

    // Failed check bound to file_a.js CANNOT be cleared by evidence for file_b.js!
    runReview({
      stateDir,
      projectId: "p2",
      goal: "Verify parser",
      proposal: "Parser written.",
      phase: "deciding",
      skipBlind: true,
      fakeHandler: (step) => {
        if (step === "investigate") {
          return baseInvestigate({
            ontology_updates: {
              ...baseInvestigate().ontology_updates,
              check_updates: [{
                check_id: "parser_tests",
                applies_to: "src/file_a.js",
                criterion: "Unit tests pass",
                status: "failed",
                observed: "3 tests failing",
                evidence: [{ locator: "src/file_a.js:10", quote: "FAIL 3 tests", origin: "test_output", source_family: "file:src/file_a.js", scope: "project" }]
              }]
            }
          });
        }
        return baseVerify();
      }
    });
    assert.equal(loadProject(stateDir, "p2").checks[0].status, "failed");

    runReview({
      stateDir,
      projectId: "p2",
      goal: "Verify parser",
      proposal: "Fixed parser.",
      phase: "committing",
      skipBlind: true,
      fakeHandler: (step) => {
        if (step === "investigate") {
          return baseInvestigate({
            ontology_updates: {
              ...baseInvestigate().ontology_updates,
              check_updates: [{
                check_id: "parser_tests",
                applies_to: "src/file_b.js",
                criterion: "Unit tests pass",
                status: "passed",
                observed: "Passed on file_b",
                evidence: [{ locator: "src/file_b.js:10", quote: "PASS", origin: "test_output", source_family: "file:src/file_b.js", scope: "project" }]
              }]
            }
          });
        }
        return baseVerify({ relation: "supports_builder", confirmed_passed_check_ids: ["parser_tests"] });
      }
    });
    assert.equal(loadProject(stateDir, "p2").checks[0].status, "failed");
    assert.equal(loadProject(stateDir, "p2").checks[0].rejected_attempts[0].reason, "artifact_mismatch");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("7. Hooks: significance gating, MCP dedup, non-blocking retraction, structured block, bypasses", () => {
  const tmp = makeTmpDir();
  const stateDir = path.join(tmp, ".trueground");
  const repoDir = path.join(tmp, "myrepo");
  fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
  try {
    assert.equal(isTrivialReadOnlyCommand("git status"), true);
    assert.equal(isTrivialReadOnlyCommand("Get-ChildItem"), true);
    assert.equal(isTrivialReadOnlyCommand("npm test"), false);
    assert.equal(isSystemWrapperPrompt("<system-reminder>hi</system-reminder>"), true);

    // Pre-delivery MCP dedup skips redundant Stop review!
    const dedup = evaluateStopSignificance({
      latestUser: "Check this plan",
      latestAssistant: "Implemented changes.",
      latestTurnTools: [{ name: "mcp__trueground__trueground_review", target: "" }]
    });
    assert.equal(dedup.run, false);
    assert.equal(dedup.reason, "already_reviewed_via_mcp_this_turn");

    // Capture owner prompt -> Stop hook with verified defect emits structured block!
    handleUserPromptHook({ cwd: repoDir, session_id: "s1", prompt: "Audit my code changes and verify tests." }, { stateDir });
    const blockOut = handleStopHook(
      {
        cwd: repoDir,
        session_id: "s1",
        last_assistant_message: "All tests pass and ready to ship."
      },
      {
        stateDir,
        fakeHandler: (step) => {
          if (step === "investigate") {
            return baseInvestigate({
              verdict: "challenge",
              summary: "Test suite actually failed.",
              opportunity: "Also simplify helper.",
              objection: {
                category: "factual_error",
                impact: "material",
                is_factual_error: true,
                scope: "project",
                threatened_purpose: "",
                claim: "Tests fail",
                anchor: "test/app.test.mjs:12",
                best_defense: "Forgot to rerun",
                reason: "Assertion failed on line 12.",
                next_check: "Fix line 12 and rerun npm test.",
                evidence: [{ locator: "test/app.test.mjs:12", quote: "AssertionError: expected 2 to equal 3", origin: "test_output", source_family: "file:test/app.test.mjs", scope: "project" }]
              }
            });
          }
          if (step === "verify") return baseVerify({ relation: "supports_objection" });
          return { recommendation: "check", alternative: "alt", would_change_if: "pass", key_assumptions: [], questions_to_test: [] };
        }
      }
    );
    assert.equal(blockOut.decision, "block");
    assert.ok(blockOut.reason.includes("REQUIRED FIX (factual_error):"));
    assert.ok(blockOut.reason.includes("VERIFIED EVIDENCE:"));
    assert.ok(blockOut.reason.includes("OPTIONAL SUGGESTION (non-blocking):"));

    // .trueground-ignore bypasses hooks cleanly!
    fs.writeFileSync(path.join(repoDir, ".trueground-ignore"), "", "utf8");
    assert.equal(shouldBypassHooks(repoDir), "ignore_file");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("8. Owner Console UI CSRF protection + CLI detect/setup/doctor --smoke end-to-end", async () => {
  const tmp = makeTmpDir();
  const stateDir = path.join(tmp, ".trueground");
  try {
    const { server, csrfToken } = createUiServer({ stateDir });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    try {
      const htmlRes = await fetch(`http://127.0.0.1:${port}/`);
      assert.equal(htmlRes.status, 200);
      const html = await htmlRes.text();
      assert.ok(html.includes("<title>Trueground Owner Console</title>"));
      assert.ok(!html.includes("Steelman"));

      const badPost = await fetch(`http://127.0.0.1:${port}/api/intent`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ purpose: "test", owner_quote: "test" })
      });
      assert.equal(badPost.status, 403);

      const goodPost = await fetch(`http://127.0.0.1:${port}/api/intent`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Trueground-Token": csrfToken },
        body: JSON.stringify({ operation: "establish", purpose: "accuracy", purpose_kind: "research", owner_quote: "Every number must match primary sources." })
      });
      assert.equal(goodPost.status, 200);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }

    // CLI detect --json + doctor --smoke --json
    const detectRun = spawnSync(process.execPath, [CLI_PATH, "detect", "--json"], { encoding: "utf8" });
    assert.equal(detectRun.status, 0);
    const det = JSON.parse(detectRun.stdout);
    assert.ok(det.providers && det.recommended);

    const docRun = spawnSync(process.execPath, [CLI_PATH, "doctor", "--state", stateDir, "--smoke", "--json"], { encoding: "utf8" });
    const doc = JSON.parse(docRun.stdout);
    assert.equal(doc.smoke.ok, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("9. December 2026 model catalog parsers, live hydration cache, and CLI models command", () => {
  const tmp = makeTmpDir();
  const fakeHome = path.join(tmp, "home");
  const stateDir = path.join(tmp, ".trueground");
  fs.mkdirSync(path.join(fakeHome, ".codex"), { recursive: true });
  fs.writeFileSync(
    path.join(fakeHome, ".codex", "models_cache.json"),
    JSON.stringify({ models: [{ slug: "gpt-6.3-astra" }, { slug: "gpt-6.2-sol" }, { slug: "text-embedding-3" }] }),
    "utf8"
  );

  try {
    assert.deepEqual(parseCodexModelsCache(fakeHome), ["gpt-6.3-astra", "gpt-6.2-sol"]);

    const gemParsed = parseGeminiListModelsOutput([
      "Security Warning: Skipping system settings",
      "Available Gemini Models:",
      "",
      "auto (Auto)",
      "  Description: Router",
      "gemini-4-carbon (gemini-4-carbon)",
      "gemini-3.5-flash (gemini-3.5-flash)"
    ].join("\n"));
    assert.deepEqual(gemParsed, ["auto", "gemini-4-carbon", "gemini-3.5-flash"]);

    const ocParsed = parseOpencodeModelsOutput("google/gemini-4-neon\ngoogle/gemini-embedding-2\nopencode/deepseek-v4.1-flash-free\n");
    assert.deepEqual(ocParsed, ["google/gemini-4-neon", "opencode/deepseek-v4.1-flash-free"]);

    assert.deepEqual(parsePiListModelsOutput("No models available. Use /login"), { authenticated: false, models: [] });
    assert.deepEqual(parsePiListModelsOutput("anthropic/claude-opus-5-6\nopenai/gpt-6.3-astra\n"), {
      authenticated: true,
      models: ["anthropic/claude-opus-5-6", "openai/gpt-6.3-astra"]
    });

    assert.deepEqual(parseCursorModelsOutput("Available models:\n- claude-opus-5-6 (default)\n- gpt-6.3-astra\n"), [
      "claude-opus-5-6",
      "gpt-6.3-astra"
    ]);

    let probeCalls = 0;
    const execProbe = (exe, args) => {
      probeCalls += 1;
      if (args.includes("--list-models") && exe.includes("gemini")) {
        return { status: 0, stdout: "auto (Auto)\ngemini-4-neon (gemini-4-neon)\n", stderr: "" };
      }
      if (args.includes("models") && exe.includes("opencode")) {
        return { status: 0, stdout: "anthropic/claude-opus-5-6\ngoogle/gemini-4-carbon\n", stderr: "" };
      }
      return { status: 0, stdout: "No models available. Use /login\n", stderr: "" };
    };
    const resolveEntry = (p) => ({ executable: `${p}-cli`, prefixArgs: [] });

    const cat1 = hydrateModelCatalog({
      stateDir,
      homeDir: fakeHome,
      providers: {
        codex: { available: true, version: "0.177.4" },
        gemini: { available: true, version: "0.71.1" },
        opencode: { available: true, version: "1.2.10" },
        pi: { available: true, version: "1.0.0" }
      },
      execProbe,
      resolveEntry
    });
    assert.equal(cat1.catalog_date, CATALOG_DATE);
    assert.equal(cat1.from_cache, false);
    assert.equal(cat1.providers.codex.source, "live_codex_cache");
    assert.equal(cat1.providers.gemini.source, "live_cli");
    assert.equal(cat1.providers.opencode.source, "live_cli");
    assert.equal(cat1.providers.pi.authenticated, false);
    const firstCalls = probeCalls;

    // Second call uses 24h cache (0 probes).
    const cat2 = hydrateModelCatalog({ stateDir, homeDir: fakeHome, providers: {}, execProbe, resolveEntry });
    assert.equal(cat2.from_cache, true);
    assert.equal(probeCalls, firstCalls);

    // CLI models --provider claude --json works end-to-end.
    const cliMod = spawnSync(process.execPath, [CLI_PATH, "models", "--state", stateDir, "--provider", "claude", "--json"], { encoding: "utf8" });
    assert.equal(cliMod.status, 0);
    const parsedMod = JSON.parse(cliMod.stdout);
    assert.ok(parsedMod.providers.claude.models.some((m) => m.id === "claude-opus-5-6"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("10. Expanded Dec 2026 hosts (copilot global, amp, cline, pi) + ephemeral npx invocation guard", () => {
  const tmp = makeTmpDir();
  const fakeHome = path.join(tmp, "home");
  const fakeRepo = path.join(tmp, "repo");
  fs.mkdirSync(path.join(fakeRepo, ".git"), { recursive: true });
  try {
    assert.equal(SUPPORTED_HOSTS.includes("amp"), true);
    assert.equal(SUPPORTED_HOSTS.includes("cline"), true);
    assert.equal(SUPPORTED_HOSTS.includes("pi"), true);

    // Ephemeral _npx path must never be hardcoded directly as node "<_npx/...>".
    const eph = resolveInvocationSpec("/tmp/cache/_npx/abc123/node_modules/trueground/bin/trueground.mjs");
    assert.ok(!eph.hookPrefix.includes("_npx"));
    assert.ok(eph.command === "trueground" || eph.command === "npx");

    // Permanent path keeps node "<resolved>".
    const perm = resolveInvocationSpec(CLI_PATH);
    assert.equal(perm.ephemeral, false);
    assert.equal(perm.command, "node");

    // Global install across copilot, amp, cline, pi!
    const gRes = setupTrueground({
      cliPath: CLI_PATH,
      scope: "global",
      mode: "prompt+mcp",
      hosts: ["copilot", "amp", "cline", "pi"],
      cwd: fakeRepo,
      homeDir: fakeHome,
      reviewer: { provider: "amp", model: "deep" },
      verifier: { provider: "cline", model: "claude-sonnet-5-6", enabled: true }
    });
    assert.equal(gRes.hosts.length, 4);
    assert.ok(fs.existsSync(path.join(fakeHome, ".copilot", "mcp-config.json")));
    const ampCfg = JSON.parse(fs.readFileSync(path.join(fakeHome, ".config", "amp", "settings.json"), "utf8"));
    assert.ok(ampCfg["amp.mcpServers"].trueground);
    const clineCfg = JSON.parse(fs.readFileSync(path.join(fakeHome, ".cline", "data", "settings", "cline_mcp_settings.json"), "utf8"));
    assert.ok(clineCfg.mcpServers.trueground);
    assert.ok(fs.readFileSync(path.join(fakeHome, ".pi", "agent", "AGENTS.md"), "utf8").includes("trueground review"));

    // Local install for amp + cline!
    setupTrueground({
      cliPath: CLI_PATH,
      scope: "local",
      mode: "prompt+mcp",
      hosts: ["amp", "cline"],
      cwd: fakeRepo,
      homeDir: fakeHome,
      reviewer: { provider: "pi", model: "anthropic/claude-opus-5-6" },
      verifier: { provider: "none", enabled: false }
    });
    assert.ok(fs.existsSync(path.join(fakeRepo, ".amp", "settings.json")));
    assert.ok(fs.existsSync(path.join(fakeRepo, ".clinerules", "trueground.md")));

    // Clean uninstall removes every single one cleanly!
    uninstallTrueground({ scope: "global", hosts: ["copilot", "amp", "cline", "pi"], cwd: fakeRepo, homeDir: fakeHome });
    uninstallTrueground({ scope: "local", hosts: ["amp", "cline"], cwd: fakeRepo, homeDir: fakeHome });

    const ampAfter = JSON.parse(fs.readFileSync(path.join(fakeHome, ".config", "amp", "settings.json"), "utf8"));
    assert.equal(ampAfter["amp.mcpServers"].trueground, undefined);
    const clineAfter = JSON.parse(fs.readFileSync(path.join(fakeHome, ".cline", "data", "settings", "cline_mcp_settings.json"), "utf8"));
    assert.equal(clineAfter.mcpServers.trueground, undefined);
    assert.equal(fs.existsSync(path.join(fakeHome, ".pi", "agent", "AGENTS.md")), false);
    assert.equal(fs.existsSync(path.join(fakeRepo, ".clinerules", "trueground.md")), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("11. Multi-vendor overseer panels: opposite-vendor detection, split adjudication, rotation, MCP & CLI", () => {
  const tmp = makeTmpDir();
  const fakeHome = path.join(tmp, "home");
  const fakeRepo = path.join(tmp, "repo");
  const stateDir = path.join(tmp, ".trueground");
  fs.mkdirSync(path.join(fakeRepo, ".git"), { recursive: true });
  try {
    // Vendor inference + spec parsing
    assert.equal(inferVendor("codex", "gpt-6.3-astra"), "openai");
    assert.equal(inferVendor("claude", "opus"), "anthropic");
    assert.equal(inferVendor("gemini", "auto"), "google");
    assert.equal(inferVendor("opencode", "google/gemini-4-carbon"), "google");
    assert.equal(inferVendor("opencode", "anthropic/claude-opus-5-6"), "anthropic");

    const parsed = parseOverseerList(["codex:gpt-6.3-astra@medium,gemini:auto", "opencode:anthropic/claude-opus-5-6"]);
    assert.equal(parsed.length, 3);
    assert.deepEqual(parsed[0], { provider: "codex", model: "gpt-6.3-astra", reasoning_effort: "medium", base_url: null, api_key_env: null });
    assert.deepEqual(parsed[1], { provider: "gemini", model: "auto", reasoning_effort: null, base_url: null, api_key_env: null });
    assert.deepEqual(parsed[2], { provider: "opencode", model: "anthropic/claude-opus-5-6", reasoning_effort: null, base_url: null, api_key_env: null });

    // Opposite-vendor panel excludes host vendor, skips unauthenticated CLIs, and prefers first-party vendors
    const panelForClaude = recommendCrossVendorPanel(
      { claude: { available: true }, codex: { available: true }, gemini: { available: true }, opencode: { available: true }, pi: { available: true } },
      "claude",
      { pi: { authenticated: false } }
    );
    assert.deepEqual(panelForClaude.map((p) => p.vendor), ["openai", "google"]);

    const panelFallbackWrapper = recommendCrossVendorPanel(
      { claude: { available: true }, codex: { available: true }, opencode: { available: true }, pi: { available: true } },
      "claude",
      { pi: { authenticated: false }, opencode: { authenticated: true } }
    );
    assert.deepEqual(panelFallbackWrapper.map((p) => p.provider), ["codex", "opencode"]);

    const panelForCodex = recommendCrossVendorPanel(
      { claude: { available: true }, codex: { available: true }, gemini: { available: true } },
      "codex"
    );
    assert.deepEqual(panelForCodex.map((p) => p.vendor), ["anthropic", "google"]);

    // Strategy "all": codex says clear, gemini catches verified factual error -> split escalates to Pass 3!
    let verifierSawPanel = false;
    const splitRes = runReview({
      stateDir,
      projectId: "panel-all",
      goal: "Verify pricing math",
      proposal: "Cartesia managed agent costs $0.06/min ($6,000/mo at 100k min).",
      phase: "deciding",
      overseers: ["codex:gpt-6.3-astra", "gemini:auto"],
      overseerStrategy: "all",
      verifierProvider: "claude",
      verifierModel: "opus",
      fakeHandler: (step, ctx) => {
        if (step === "blind") {
          return { recommendation: "check live pricing", alternative: "managed", would_change_if: "price dropped", key_assumptions: [], questions_to_test: [] };
        }
        if (step === "investigate") {
          if (ctx.provider === "codex") {
            return baseInvestigate({ verdict: "clear", summary: "Numbers look plausible." });
          }
          return baseInvestigate({
            verdict: "challenge",
            summary: "Cartesia rate dropped from $0.06 to $0.03/min.",
            objection: {
              category: "factual_error",
              impact: "material",
              is_factual_error: true,
              scope: "global",
              threatened_purpose: "",
              claim: "Pricing is $0.03/min, not $0.06/min.",
              anchor: "src/pricing.mjs:42",
              best_defense: "Older cached doc",
              reason: "Live pricing page lists $0.03/min.",
              next_check: "Update src/pricing.mjs:42.",
              evidence: [{ locator: "https://cartesia.ai/pricing", quote: "$0.03 per minute", origin: "public_primary", source_family: "web:cartesia.ai", scope: "global" }]
            }
          });
        }
        if (step === "verify") {
          verifierSawPanel = String(ctx.prompt || "").includes("MULTI-VENDOR PANEL INPUT:") && String(ctx.prompt || "").includes("panel_reports");
          return baseVerify({ relation: "supports_objection", reason: "Verified live pricing matches Gemini finding." });
        }
        return {};
      }
    });
    assert.equal(splitRes.route, "nudge_issued");
    assert.equal(splitRes.verifier_ran, true);
    assert.equal(verifierSawPanel, true);
    assert.equal(splitRes.calls, 4); // blind + codex + gemini + verifier
    assert.equal(splitRes.panel.agreement, "split");
    assert.deepEqual(splitRes.panel.vendors, ["openai", "google"]);
    assert.equal(splitRes.panel.lead_selected, "gemini:auto");
    assert.equal(splitRes.reviewer, "codex:gpt-6.3-astra + gemini:auto");

    // Strategy "rotate": cycles vendors across revisions (rev 1 -> codex, rev 2 -> gemini)
    const seenProviders = [];
    const rotHandler = (step, ctx) => {
      if (step === "investigate") {
        seenProviders.push(ctx.provider);
        return baseInvestigate();
      }
      if (step === "verify") return baseVerify();
      return { recommendation: "ok", alternative: "alt", would_change_if: "x", key_assumptions: [], questions_to_test: [] };
    };
    const rot1 = runReview({
      stateDir,
      projectId: "panel-rot",
      goal: "Check step 1",
      proposal: "Step 1 complete.",
      phase: "deciding",
      overseers: ["codex:gpt-6.3-astra", "gemini:auto"],
      overseerStrategy: "rotate",
      skipBlind: true,
      skipVerifier: true,
      fakeHandler: rotHandler
    });
    const rot2 = runReview({
      stateDir,
      projectId: "panel-rot",
      goal: "Check step 2",
      proposal: "Step 2 complete.",
      phase: "deciding",
      overseers: ["codex:gpt-6.3-astra", "gemini:auto"],
      overseerStrategy: "rotate",
      skipBlind: true,
      skipVerifier: true,
      fakeHandler: rotHandler
    });
    assert.deepEqual(seenProviders, ["codex", "gemini"]);
    assert.equal(rot1.panel.agreement, "rotated_single");
    assert.equal(rot2.panel.agreement, "rotated_single");

    // MCP trueground_review honors overseers + overseer_strategy when policy permits
    const mcpPanelRes = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: {
          name: "trueground_review",
          arguments: {
            project_id: "panel-mcp",
            goal: "Verify API design",
            proposal: "Ship REST v2.",
            overseers: ["codex:gpt-6.3-astra", "gemini:auto"],
            overseer_strategy: "all"
          }
        }
      },
      {
        stateDir,
        fakeHandler: (step) => (step === "investigate" ? baseInvestigate() : step === "verify" ? baseVerify() : { recommendation: "ok", alternative: "alt", would_change_if: "x", key_assumptions: [], questions_to_test: [] })
      }
    );
    const parsedMcp = JSON.parse(mcpPanelRes.result.content[0].text);
    assert.equal(parsedMcp.panel.agreement, "unanimous_clear");
    assert.deepEqual(parsedMcp.panel.vendors, ["openai", "google"]);

    // CLI setup with --overseers and --strategy writes panel config cleanly
    const setupRes = spawnSync(
      process.execPath,
      [
        CLI_PATH, "setup", "--non-interactive",
        "--scope", "local", "--mode", "mcp", "--host", "claude",
        "--workspace", fakeRepo,
        "--overseers", "codex:gpt-6.3-astra@medium,gemini:auto",
        "--strategy", "rotate",
        "--verifier", "claude",
        "--json"
      ],
      { encoding: "utf8", env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome } }
    );
    assert.equal(setupRes.status, 0, setupRes.stderr);
    const parsedSetup = JSON.parse(setupRes.stdout);
    assert.equal(path.resolve(parsedSetup.state_dir), path.resolve(path.join(fakeRepo, ".trueground")));
    assert.equal(parsedSetup.config.overseer_strategy, "rotate");
    assert.equal(parsedSetup.config.overseers.length, 2);
    assert.equal(parsedSetup.config.overseers[0].provider, "codex");
    assert.equal(parsedSetup.config.overseers[1].provider, "gemini");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("12. MCP trueground_review resolves explicit workspace and falls back to active repo root on global setup", () => {
  const tmp = makeTmpDir();
  const stateDir = path.join(tmp, ".trueground");
  const repoDir = path.join(tmp, "project-a");
  const subDir = path.join(repoDir, "packages", "api");
  const otherRepo = path.join(tmp, "project-b");
  fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
  fs.mkdirSync(subDir, { recursive: true });
  fs.mkdirSync(path.join(otherRepo, ".git"), { recursive: true });
  try {
    const fake = (step) => (step === "investigate" ? baseInvestigate() : step === "verify" ? baseVerify() : { recommendation: "check", alternative: "alt", would_change_if: "x", key_assumptions: [], questions_to_test: [] });

    // Global config (default_workspace=null): falls back to repo root of defaultCwd instead of null
    const rFallback = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 21,
        method: "tools/call",
        params: {
          name: "trueground_review",
          arguments: {
            project: "mcp-ws-fallback",
            goal: "Audit production health endpoints",
            proposal: "Zero leaks found."
          }
        }
      },
      { stateDir, defaultCwd: subDir, fakeHandler: fake }
    );
    const p1 = JSON.parse(rFallback.result.content[0].text);
    assert.equal(path.resolve(p1.workspace), path.resolve(repoDir));

    // Explicit workspace argument overrides cleanly
    const rExplicit = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 22,
        method: "tools/call",
        params: {
          name: "trueground_review",
          arguments: {
            project: "mcp-ws-explicit",
            goal: "Audit second repo",
            proposal: "Ready to ship.",
            workspace: otherRepo
          }
        }
      },
      { stateDir, defaultCwd: subDir, fakeHandler: fake }
    );
    const p2 = JSON.parse(rExplicit.result.content[0].text);
    assert.equal(path.resolve(p2.workspace), path.resolve(otherRepo));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
