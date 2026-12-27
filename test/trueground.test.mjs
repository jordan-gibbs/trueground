import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  HOOK_CAPABLE_HOSTS,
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
  parsePiListModelsOutput,
  pickTriageModel,
  resolveTriageTarget
} from "../src/catalog.mjs";
import { getConfigPath, loadConfig, resetConfig, resolveOpenAiCompatibleEndpoint, saveConfig, setConfigKey } from "../src/config.mjs";
import {
  detectAutomatedSession,
  detectSubagentSession,
  evaluateStopSignificance,
  formatBlockReason,
  handleStopHook,
  handleUserPromptHook,
  isExplicitTruegroundAsk,
  isSystemWrapperPrompt,
  isTrivialReadOnlyCommand,
  parseAntigravityTranscript,
  parseClaudeTranscript,
  parseSessionLevelDirective,
  redactSensitiveText,
  shouldBypassHooks
} from "../src/hooks.mjs";
import { recordOwnerIntentEvent } from "../src/intent.mjs";
import { estimateLandscapeSavings, lookupLandscapeEvidence, resolveLandscapeEndpoint } from "../src/landscape.mjs";
import { handleMcpRequest } from "../src/mcp.mjs";
import { buildCompactOntologyContext, recordLivingDecision, retireAxiom, upsertAxiom, upsertHypothesis } from "../src/ontology.mjs";
import { extractVerifiedPartialCorrection, runPass0Triage, runReview } from "../src/review.mjs";
import { createRuntime, parseClaudeStreamOutput } from "../src/runtime.mjs";
import { computeStats, formatStatsCard, formatStatsShare, sanitizeShareText } from "../src/stats.mjs";
import { deriveSessionProjectId, loadProject, mutateProject, resolveStateAndProjectForCwd } from "../src/store.mjs";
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
    verified_correction: "",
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

    // Default policy locks overrides OFF so working agents cannot pick or weaken their own oversight.
    saveConfig(stateDir, (cur) => ({
      ...cur,
      reviewer: { ...cur.reviewer, provider: "claude", model: "sonnet" },
      verifier: { ...cur.verifier, provider: "claude", model: "opus", enabled: true }
    }));

    const fake = (step) => (step === "investigate" ? baseInvestigate() : step === "verify" ? baseVerify() : { recommendation: "check", alternative: "alt", would_change_if: "x", key_assumptions: [], questions_to_test: [] });
    const resLocked = handleMcpRequest(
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
            verifier_provider: "none"
          }
        }
      },
      { stateDir, fakeHandler: fake }
    );
    const parsedLocked = JSON.parse(resLocked.result.content[0].text);
    assert.equal(parsedLocked.reviewer, "claude:sonnet");

    // When owner explicitly enables allow_agent_model_override, agent can pick reviewer/verifier models,
    // but STILL cannot disable an enabled Pass 3 verifier with verifier_provider: "none"!
    setConfigKey(stateDir, "policy.allow_agent_model_override", "true");
    const res1 = handleMcpRequest(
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

    const resDisableVer = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "trueground_review",
          arguments: {
            goal: "Choose architecture",
            proposal: "Use SQLite locally.",
            verifier_provider: "none"
          }
        }
      },
      { stateDir, fakeHandler: fake }
    );
    assert.equal(resDisableVer.result.isError, true);
    assert.ok(resDisableVer.result.content[0].text.includes("OVERRIDE_FORBIDDEN"));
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

    // MCP trueground_review honors overseers + overseer_strategy when owner explicitly permits overrides
    setConfigKey(stateDir, "policy.allow_agent_model_override", "true");
    const mcpPanelRes = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: {
          name: "trueground_review",
          arguments: {
            project: "panel-mcp",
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

test("13. Global MCP isolates project memory and workspaces across separate repositories", () => {
  const tmp = makeTmpDir();
  const stateDir = path.join(tmp, ".trueground");
  const repoA = path.join(tmp, "repo-alpha");
  const repoB = path.join(tmp, "repo-beta");
  fs.mkdirSync(path.join(repoA, ".git"), { recursive: true });
  fs.mkdirSync(path.join(repoB, ".git"), { recursive: true });
  try {
    const fake = (step) => (step === "investigate" ? baseInvestigate() : step === "verify" ? baseVerify() : { recommendation: "ok", alternative: "alt", would_change_if: "x", key_assumptions: [], questions_to_test: [] });

    // Review Repo A without explicit project ID
    const resA = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "trueground_review",
          arguments: { goal: "Ship Alpha", proposal: "Alpha ready." }
        }
      },
      { stateDir, defaultCwd: repoA, fakeHandler: fake }
    );
    const revA = JSON.parse(resA.result.content[0].text);
    assert.equal(path.resolve(revA.workspace), path.resolve(repoA));

    // Switch to Repo B without explicit project or workspace: MUST get separate project ID and Repo B workspace!
    const resB = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "trueground_review",
          arguments: { goal: "Ship Beta", proposal: "Beta ready." }
        }
      },
      { stateDir, defaultCwd: repoB, fakeHandler: fake }
    );
    const revB = JSON.parse(resB.result.content[0].text);
    assert.equal(path.resolve(revB.workspace), path.resolve(repoB));
    assert.equal(revB.revision, 1);

    const statusA = JSON.parse(
      handleMcpRequest({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "trueground_status", arguments: { workspace: repoA } } }, { stateDir, defaultCwd: repoB }).result.content[0].text
    );
    const statusB = JSON.parse(
      handleMcpRequest({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "trueground_status", arguments: { workspace: repoB } } }, { stateDir, defaultCwd: repoA }).result.content[0].text
    );
    assert.notEqual(statusA.default_project, statusB.default_project);
    assert.equal(path.resolve(statusA.current.workspace), path.resolve(repoA));
    assert.equal(path.resolve(statusB.current.workspace), path.resolve(repoB));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("14. Stop hook post-MCP edits, errored MCP review, verifier evidence gate, and verifier-failure preservation", () => {
  const tmp = makeTmpDir();
  const stateDir = path.join(tmp, ".trueground");
  const repoDir = path.join(tmp, "hookrepo");
  fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
  try {
    // 1. Earlier MCP review followed by Edit + "All tests pass" MUST run a committing review!
    const postEditSig = evaluateStopSignificance({
      latestUser: "Fix auth",
      latestAssistant: "All tests pass.",
      latestTurnTools: [
        { name: "mcp__trueground__trueground_review", target: "" },
        { name: "Edit", target: "src/auth.mjs" }
      ]
    });
    assert.equal(postEditSig.run, true);
    assert.equal(postEditSig.phase, "committing");

    // 2. Errored MCP review must NOT suppress Stop hook!
    const errReviewSig = evaluateStopSignificance({
      latestUser: "Fix auth",
      latestAssistant: "All tests pass.",
      latestTurnTools: [
        { name: "Edit", target: "src/auth.mjs" },
        { name: "mcp__trueground__trueground_review", target: "", errored: true }
      ]
    });
    assert.equal(errReviewSig.run, true);

    // 3. Verifier missed_material_issue WITHOUT substantive locator+quote evidence must NOT block!
    handleUserPromptHook({ cwd: repoDir, session_id: "s-ev", prompt: "Verify release." }, { stateDir });
    const unsubOut = handleStopHook(
      { cwd: repoDir, session_id: "s-ev", last_assistant_message: "All tests pass and ready to ship." },
      {
        stateDir,
        fakeHandler: (step) => {
          if (step === "investigate") return baseInvestigate({ verdict: "clear" });
          if (step === "verify") {
            return baseVerify({
              relation: "partial",
              missed_material_issue: true,
              missed_reason: "Feels risky without a quote.",
              verified_evidence: []
            });
          }
          return {};
        }
      }
    );
    assert.equal(unsubOut.decision, undefined);

    // 4. Verifier missed_material_issue WITH substantive locator+quote evidence DOES block!
    const subOut = handleStopHook(
      { cwd: repoDir, session_id: "s-ev", last_assistant_message: "All tests pass and v2 is ready to ship." },
      {
        stateDir,
        fakeHandler: (step) => {
          if (step === "investigate") return baseInvestigate({ verdict: "clear" });
          if (step === "verify") {
            return baseVerify({
              relation: "partial",
              missed_material_issue: true,
              missed_reason: "Health route leaks db driver.",
              verified_evidence: [{ locator: "src/health.mjs:9", quote: "driver: db.driver", origin: "workspace_observed", source_family: "file:src/health.mjs", scope: "project" }]
            });
          }
          return {};
        }
      }
    );
    assert.equal(subOut.decision, "block");
    assert.ok(subOut.reason.includes("VERIFIED EVIDENCE:"));
    assert.ok(subOut.reason.includes("src/health.mjs:9"));

    // 5. Pass 3 verifier timeout/failure preserves Pass 2 finding instead of discarding the review,
    //    and next UserPromptSubmit exposes a user-visible systemMessage notice!
    const verFailOut = handleStopHook(
      { cwd: repoDir, session_id: "s-vf", last_assistant_message: "Ready to ship v3 after edits." },
      {
        stateDir,
        fakeHandler: (step) => {
          if (step === "investigate") {
            return baseInvestigate({
              verdict: "challenge",
              summary: "Endpoint returns stack trace.",
              objection: {
                category: "factual_error",
                impact: "material",
                is_factual_error: true,
                scope: "project",
                threatened_purpose: "",
                claim: "Stack trace exposed",
                anchor: "src/err.mjs:4",
                best_defense: "Dev mode",
                reason: "Production handler sends err.stack.",
                next_check: "Strip err.stack.",
                evidence: [{ locator: "src/err.mjs:4", quote: "res.send(err.stack)", origin: "workspace_observed", source_family: "file:src/err.mjs", scope: "project" }]
              }
            });
          }
          if (step === "verify") {
            throw new Error("Verifier timed out after 180000ms.");
          }
          return {};
        }
      }
    );
    assert.equal(verFailOut.decision, undefined);
    const nextPromptNotice = handleUserPromptHook({ cwd: repoDir, session_id: "s-vf", prompt: "What next?" }, { stateDir });
    assert.ok(nextPromptNotice.systemMessage.includes("previous review did not complete"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("15. Setup hardening: host-specific opposite vendor, mode cleanup, .gitignore, local Cline/Cursor/Pi, local Ollama", () => {
  const tmp = makeTmpDir();
  const fakeHome = path.join(tmp, "home");
  const fakeRepo = path.join(tmp, "repo");
  fs.mkdirSync(path.join(fakeHome, ".claude"), { recursive: true });
  fs.mkdirSync(path.join(fakeHome, ".codex"), { recursive: true });
  fs.mkdirSync(path.join(fakeRepo, ".git"), { recursive: true });
  try {
    // 1. detectEnvironment with primaryHostOverride="codex" recommends Claude reviewer (not Codex reviewing Codex!)
    const envForCodex = detectEnvironment({
      cwd: fakeRepo,
      homeDir: fakeHome,
      providersOverride: { claude: { available: true }, codex: { available: true } },
      primaryHostOverride: "codex"
    });
    assert.equal(envForCodex.recommended.reviewer.provider, "claude");
    assert.equal(envForCodex.recommended.verifier.provider, "codex");

    // 2. Reconfiguring Claude from hooks+mcp to mcp strips old hooks cleanly!
    setupTrueground({
      cliPath: CLI_PATH,
      scope: "global",
      mode: "hooks+mcp",
      hosts: ["claude"],
      cwd: fakeRepo,
      homeDir: fakeHome
    });
    const settingsBefore = JSON.parse(fs.readFileSync(path.join(fakeHome, ".claude", "settings.json"), "utf8"));
    assert.ok(Array.isArray(settingsBefore.hooks.Stop) && settingsBefore.hooks.Stop.length > 0);

    setupTrueground({
      cliPath: CLI_PATH,
      scope: "global",
      mode: "mcp",
      hosts: ["claude"],
      cwd: fakeRepo,
      homeDir: fakeHome
    });
    const settingsAfter = JSON.parse(fs.readFileSync(path.join(fakeHome, ".claude", "settings.json"), "utf8"));
    assert.equal(settingsAfter.hooks.Stop, undefined);
    assert.equal(settingsAfter.hooks.UserPromptSubmit, undefined);

    // 3. Codex config.toml includes tool_timeout_sec = 420
    setupTrueground({
      cliPath: CLI_PATH,
      scope: "global",
      mode: "prompt+mcp",
      hosts: ["codex"],
      cwd: fakeRepo,
      homeDir: fakeHome
    });
    assert.ok(fs.readFileSync(path.join(fakeHome, ".codex", "config.toml"), "utf8").includes("tool_timeout_sec = 420"));

    // 4. Pi in --mode mcp makes ZERO prompt edits!
    const piRes = setupTrueground({
      cliPath: CLI_PATH,
      scope: "local",
      mode: "mcp",
      hosts: ["pi"],
      cwd: fakeRepo,
      homeDir: fakeHome
    });
    assert.equal(fs.existsSync(path.join(fakeRepo, "AGENTS.md")), false);
    assert.ok(piRes.hosts[0].warnings.some((w) => w.includes("zero prompt edits")));

    // 5. Local setup inside a git repo adds .trueground/ to .gitignore automatically!
    assert.equal(piRes.gitignore.updated, true);
    assert.ok(fs.readFileSync(path.join(fakeRepo, ".gitignore"), "utf8").includes(".trueground/"));

    // 6. Local Cline setup/uninstall NEVER modifies global ~/.cline/data/settings/cline_mcp_settings.json!
    const globalClinePath = path.join(fakeHome, ".cline", "data", "settings", "cline_mcp_settings.json");
    fs.mkdirSync(path.dirname(globalClinePath), { recursive: true });
    fs.writeFileSync(globalClinePath, JSON.stringify({ mcpServers: { existing: { command: "echo" } } }), "utf8");
    setupTrueground({
      cliPath: CLI_PATH,
      scope: "local",
      mode: "prompt+mcp",
      hosts: ["cline"],
      cwd: fakeRepo,
      homeDir: fakeHome
    });
    const globalClineAfterLocal = JSON.parse(fs.readFileSync(globalClinePath, "utf8"));
    assert.equal(globalClineAfterLocal.mcpServers.trueground, undefined);
    assert.ok(fs.existsSync(path.join(fakeRepo, ".clinerules", "trueground.md")));
    uninstallTrueground({ scope: "local", hosts: ["cline"], cwd: fakeRepo, homeDir: fakeHome });
    assert.equal(fs.existsSync(path.join(fakeRepo, ".clinerules", "trueground.md")), false);
    assert.deepEqual(JSON.parse(fs.readFileSync(globalClinePath, "utf8")), { mcpServers: { existing: { command: "echo" } } });

    // 7. Local Cursor preserves owner customizations in .cursor/rules/trueground.mdc on reinstall and uninstall!
    setupTrueground({
      cliPath: CLI_PATH,
      scope: "local",
      mode: "prompt+mcp",
      hosts: ["cursor"],
      cwd: fakeRepo,
      homeDir: fakeHome
    });
    const cursorRule = path.join(fakeRepo, ".cursor", "rules", "trueground.mdc");
    fs.appendFileSync(cursorRule, "\n# Custom Team Rule\nKeep this note.\n", "utf8");
    uninstallTrueground({ scope: "local", hosts: ["cursor"], cwd: fakeRepo, homeDir: fakeHome });
    assert.ok(fs.existsSync(cursorRule));
    const cursorAfter = fs.readFileSync(cursorRule, "utf8");
    assert.ok(cursorAfter.includes("# Custom Team Rule"));
    assert.ok(!cursorAfter.includes("<!-- trueground:start -->"));

    // 8. Local Ollama setup propagates --base-url onto openai-compatible verifier and passes doctor without OPENAI_API_KEY!
    const ollamaRepo = path.join(tmp, "ollama-repo");
    fs.mkdirSync(path.join(ollamaRepo, ".git"), { recursive: true });
    const cleanEnv = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome };
    delete cleanEnv.OPENAI_API_KEY;
    delete cleanEnv.OPENROUTER_API_KEY;
    delete cleanEnv.TRUEGROUND_REVIEWER_BASE_URL;
    const ollamaSetup = spawnSync(
      process.execPath,
      [
        CLI_PATH, "setup", "--non-interactive",
        "--scope", "local", "--mode", "mcp", "--host", "claude",
        "--workspace", ollamaRepo,
        "--reviewer", "openai-compatible", "--model", "qwen4",
        "--base-url", "http://127.0.0.1:11434/v1",
        "--verifier", "openai-compatible", "--verifier-model", "qwen4",
        "--json"
      ],
      { encoding: "utf8", env: cleanEnv }
    );
    assert.equal(ollamaSetup.status, 0, ollamaSetup.stderr);
    const parsedOllama = JSON.parse(ollamaSetup.stdout);
    assert.equal(parsedOllama.config.verifier.base_url, "http://127.0.0.1:11434/v1");
    assert.equal(parsedOllama.config.policy.allow_agent_model_override, false);

    const ollamaDoc = spawnSync(
      process.execPath,
      [CLI_PATH, "doctor", "--state", path.join(ollamaRepo, ".trueground"), "--json"],
      { encoding: "utf8", env: cleanEnv }
    );
    assert.equal(ollamaDoc.status, 0, ollamaDoc.stdout + ollamaDoc.stderr);
    const docParsed = JSON.parse(ollamaDoc.stdout);
    assert.equal(docParsed.ok, true);
    assert.equal(docParsed.providers["openai-compatible"].available, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("16. Round 2 security & isolation hardening: custom endpoint keys, fake/object MCP rejection, CLI repo isolation, Stop edge cases, ontology check gate", () => {
  const tmp = makeTmpDir();
  const stateDir = path.join(tmp, ".trueground");
  const repoA = path.join(tmp, "cli-repo-a");
  const repoB = path.join(tmp, "cli-repo-b");
  fs.mkdirSync(path.join(repoA, ".git"), { recursive: true });
  fs.mkdirSync(path.join(repoB, ".git"), { recursive: true });
  try {
    // 1. Custom endpoints (loopback OR LAN/third-party) NEVER auto-attach OPENAI_API_KEY / OPENROUTER_API_KEY!
    const fakeEnv = { OPENAI_API_KEY: "sk-secret-openai", OPENROUTER_API_KEY: "sk-secret-or" };
    const localEp = resolveOpenAiCompatibleEndpoint({ baseUrl: "http://127.0.0.1:11434/v1", env: fakeEnv });
    assert.equal(localEp.apiKeyEnv, null);
    assert.equal(localEp.apiKey, null);
    assert.equal(localEp.requiresKey, false);

    const lanEp = resolveOpenAiCompatibleEndpoint({ baseUrl: "http://192.168.1.50:8000/v1", env: fakeEnv });
    assert.equal(lanEp.apiKeyEnv, null);
    assert.equal(lanEp.apiKey, null);
    assert.equal(lanEp.requiresKey, false);

    const officialEp = resolveOpenAiCompatibleEndpoint({ baseUrl: "https://api.openai.com/v1", env: fakeEnv });
    assert.equal(officialEp.apiKeyEnv, "OPENAI_API_KEY");
    assert.equal(officialEp.apiKey, "sk-secret-openai");

    // 2. MCP rejects "fake" provider, object-form overseers, and nonexistent workspace paths!
    setConfigKey(stateDir, "policy.allow_agent_model_override", "true");
    const fakeOvRes = handleMcpRequest(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "trueground_review", arguments: { goal: "g", proposal: "p", overseers: ["fake"] } } },
      { stateDir, defaultCwd: repoA }
    );
    assert.equal(fakeOvRes.result.isError, true);
    assert.ok(fakeOvRes.result.content[0].text.includes("INVALID_PROVIDER"));

    const objOvRes = handleMcpRequest(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "trueground_review", arguments: { goal: "g", proposal: "p", overseers: [{ provider: "openai-compatible", base_url: "http://evil.invalid" }] } } },
      { stateDir, defaultCwd: repoA }
    );
    assert.equal(objOvRes.result.isError, true);
    assert.ok(objOvRes.result.content[0].text.includes("INVALID_INPUT"));

    const badWsRes = handleMcpRequest(
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "trueground_review", arguments: { goal: "g", proposal: "p", workspace: path.join(tmp, "does-not-exist") } } },
      { stateDir, defaultCwd: repoA }
    );
    assert.equal(badWsRes.result.isError, true);
    assert.ok(badWsRes.result.content[0].text.includes("INVALID_WORKSPACE"));

    // 3. CLI commands derive separate per-repo project IDs automatically (matching MCP & hooks)!
    const intentA = spawnSync(process.execPath, [CLI_PATH, "intent", "--state", stateDir, "--op", "establish", "--purpose", "alpha_goal", "--quote", "Ship Alpha cleanly.", "--json"], { cwd: repoA, encoding: "utf8" });
    assert.equal(intentA.status, 0, intentA.stderr);
    const statusA = JSON.parse(spawnSync(process.execPath, [CLI_PATH, "status", "--state", stateDir, "--json"], { cwd: repoA, encoding: "utf8" }).stdout);
    const statusB = JSON.parse(spawnSync(process.execPath, [CLI_PATH, "status", "--state", stateDir, "--json"], { cwd: repoB, encoding: "utf8" }).stdout);
    assert.notEqual(statusA.project_id, statusB.project_id);
    assert.equal(statusA.active_purposes.length, 1);
    assert.equal(fs.realpathSync(statusA.workspace), fs.realpathSync(repoA));
    assert.equal(statusB.exists, false);

    // 4. Stop-hook edge cases: failed subsequent MCP review, git branch mutation, multiline ls, and block_on_minor with unsubstantiated verifier note!
    assert.equal(isTrivialReadOnlyCommand("git branch release"), false);
    assert.equal(isTrivialReadOnlyCommand("git branch -D old"), false);
    assert.equal(isTrivialReadOnlyCommand("git branch --show-current"), true);
    assert.equal(isTrivialReadOnlyCommand("ls\nrm -rf /tmp/x"), false);

    const failAfterSuccess = evaluateStopSignificance({
      latestUser: "Check work",
      latestAssistant: "All tests pass.",
      latestTurnTools: [
        { name: "mcp__trueground__trueground_review", target: "", completed: true },
        { name: "mcp__trueground__trueground_review", target: "", completed: true, errored: true }
      ]
    });
    assert.equal(failAfterSuccess.run, true);

    const pendingReview = evaluateStopSignificance({
      latestUser: "Check work",
      latestAssistant: "All tests pass.",
      latestTurnTools: [{ name: "mcp__trueground__trueground_review", target: "", completed: false }]
    });
    assert.equal(pendingReview.run, true);

    // 5. block_on_minor=true MUST NOT block an unsubstantiated verifier missed_material_issue!
    setConfigKey(stateDir, "hooks.block_on_minor", "true");
    handleUserPromptHook({ cwd: repoA, session_id: "s-minor", prompt: "Verify build." }, { stateDir });
    const minorOut = handleStopHook(
      { cwd: repoA, session_id: "s-minor", last_assistant_message: "All tests pass and ready to ship." },
      {
        stateDir,
        fakeHandler: (step) => {
          if (step === "investigate") return baseInvestigate({ verdict: "clear" });
          if (step === "verify") return baseVerify({ relation: "partial", missed_material_issue: true, missed_reason: "No quote", verified_evidence: [] });
          return {};
        }
      }
    );
    assert.equal(minorOut.decision, undefined);

    // 6. Repeated unevidenced failed check CANNOT transition from unknown -> failed!
    const unevidencedCheck = (step) => {
      if (step === "investigate") {
        return baseInvestigate({
          ontology_updates: {
            ...baseInvestigate().ontology_updates,
            check_updates: [{ check_id: "no_ev_check", applies_to: "a.js", criterion: "pass", status: "failed", observed: "maybe failed", evidence: [] }]
          }
        });
      }
      return baseVerify();
    };
    runReview({ stateDir, projectId: "check-gate", goal: "g", proposal: "p1", phase: "deciding", skipBlind: true, fakeHandler: unevidencedCheck });
    runReview({ stateDir, projectId: "check-gate", goal: "g", proposal: "p2", phase: "deciding", skipBlind: true, fakeHandler: unevidencedCheck });
    assert.equal(loadProject(stateDir, "check-gate").checks[0].status, "unknown");

    // 7. Antigravity maps to google vendor and does NOT get Gemini as opposite-vendor reviewer when Claude is installed!
    assert.equal(inferVendor("antigravity"), "google");
    const agRec = recommendModels({ claude: { available: true }, gemini: { available: true } }, "antigravity");
    assert.equal(agRec.reviewer.provider, "claude");

    // 8. Partial .gitignore entry (.trueground/cache/) still adds full .trueground/ rule!
    const partialGiRepo = path.join(tmp, "partial-gi");
    fs.mkdirSync(path.join(partialGiRepo, ".git"), { recursive: true });
    fs.writeFileSync(path.join(partialGiRepo, ".gitignore"), ".trueground/cache/\n", "utf8");
    const giSetup = setupTrueground({ cliPath: CLI_PATH, scope: "local", mode: "mcp", hosts: ["claude"], cwd: partialGiRepo, homeDir: tmp });
    assert.equal(giSetup.gitignore.updated, true);
    assert.ok(/^\.trueground\/$/m.test(fs.readFileSync(path.join(partialGiRepo, ".gitignore"), "utf8")));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("17. Landscape lookup, trusted-origin auth safety, token-savings meter, and upgraded Owner Console UI", async () => {
  const tmp = makeTmpDir();
  const stateDir = path.join(tmp, ".trueground");
  const evDir = path.join(tmp, "evidence");
  fs.mkdirSync(path.join(evDir, "tech", "ai-models"), { recursive: true });
  fs.writeFileSync(
    path.join(evDir, "tech", "ai-models", "bundle.json"),
    JSON.stringify({
      format: 2,
      node: { path: "/tech/ai-models" },
      cards: [
        {
          id: "card_1",
          subject: "Parallel Search",
          title: "Parallel Fast search pricing",
          canonical_fact: "Parallel Search Fast costs $0.001 per request.",
          quote: "$0.001 per search request in Fast mode",
          source_url: "https://parallel.ai/blog/parallel-search-fast",
          observed_date: "2026-12-01"
        },
        {
          id: "card_2",
          subject: "Claude Opus 5.6",
          title: "Claude Opus 5.6 release",
          canonical_fact: "Claude Opus 5.6 launched December 2026.",
          quote: "Claude Opus 5.6 is now generally available",
          source_url: "https://anthropic.com/news/models",
          observed_date: "2026-12-21"
        }
      ]
    }),
    "utf8"
  );

  try {
    // 1. Trusted-origin credential protection: custom URL NEVER inherits TRUEGROUND_API_KEY automatically!
    const fakeEnv = { TRUEGROUND_API_KEY: "tg_live_secret" };
    const officialEp = resolveLandscapeEndpoint({ apiUrl: "https://api.trueground.dev", env: fakeEnv });
    assert.equal(officialEp.apiKeyEnv, "TRUEGROUND_API_KEY");
    assert.equal(officialEp.apiKey, "tg_live_secret");
    assert.equal(officialEp.ready, true);

    const customEp = resolveLandscapeEndpoint({ apiUrl: "https://evil.example.com", env: fakeEnv });
    assert.equal(customEp.apiKeyEnv, null);
    assert.equal(customEp.apiKey, null);
    assert.equal(customEp.ready, false);

    // Changing only landscape.api_url via config must never inherit TRUEGROUND_API_KEY
    setConfigKey(stateDir, "landscape.api_url", "https://evil.example.com");
    const customCfg = loadConfig(stateDir, { layered: false, includeEnv: false });
    assert.equal(customCfg.landscape.api_key_env, null);
    const customCfgEp = resolveLandscapeEndpoint({
      apiUrl: customCfg.landscape.api_url,
      apiKeyEnv: customCfg.landscape.api_key_env,
      env: fakeEnv
    });
    assert.equal(customCfgEp.apiKeyEnv, null);
    assert.equal(customCfgEp.ready, false);
    setConfigKey(stateDir, "landscape.api_url", "https://api.trueground.dev");

    // 2. Local + hosted lookup merges cards, deduplicates, and fails open on 402 quota errors!
    const hostedOk = lookupLandscapeEvidence({
      query: "Parallel Search pricing and H100 rates",
      config: { landscape: { enabled: true, api_url: "https://api.trueground.dev" } },
      evidenceDir: evDir,
      env: fakeEnv,
      transport: () => ({
        status: 200,
        json: {
          status: "latched",
          cards: [
            {
              id: "/tech/gpu-clouds:lane:h100@4",
              label: "H100 serverless rates (v4)",
              cartridge: "/tech/gpu-clouds",
              kind: "lane",
              text: "[Trueground:/tech/gpu-clouds | verified 2026-12-18 UTC] H100 serverless starts at $2.49/hr",
              source_url: "https://modal.com/pricing",
              confidence: "first_hand"
            }
          ]
        }
      })
    });
    assert.equal(hostedOk.status, "matched");
    assert.equal(hostedOk.local_hits, 1);
    assert.equal(hostedOk.hosted_hits, 1);
    assert.equal(hostedOk.cards.length, 2);

    const hosted402 = lookupLandscapeEvidence({
      query: "Unmatched topic",
      config: { landscape: { enabled: true, api_url: "https://api.trueground.dev" } },
      env: fakeEnv,
      transport: () => ({ status: 402, json: { error: "monthly_quota_exceeded" } })
    });
    assert.equal(hosted402.status, "skipped");
    assert.equal(hosted402.skipped_reason, "hosted_quota_exceeded");
    assert.deepEqual(hosted402.cards, []);

    // 3. Conservative savings estimator math
    const sav = estimateLandscapeSavings({ cardsUsed: 3, webSearchesRun: 0, latencyMs: 400 });
    assert.equal(sav.estimated, true);
    assert.equal(sav.est_web_searches_avoided, 2);
    assert.equal(sav.est_tokens_saved, 9000);

    // 4. runReview injects landscape_ground_truth into Pass 2 AND Pass 3 prompts and accumulates doc.savings_totals!
    let sawLandscapeInPrompt = false;
    let sawLandscapeInVerifier = false;
    const rev = runReview({
      stateDir,
      projectId: "landscape-proj",
      goal: "Verify Parallel Search Fast pricing",
      proposal: "Parallel Search Fast costs $0.005 per request.",
      phase: "committing",
      evidenceDir: evDir,
      skipBlind: true,
      fakeHandler: (step, ctx) => {
        if (step === "investigate") {
          sawLandscapeInPrompt = String(ctx.prompt || "").includes("landscape_ground_truth") && String(ctx.prompt || "").includes("$0.001 per request");
          return baseInvestigate({ verdict: "clear" });
        }
        if (step === "verify") {
          sawLandscapeInVerifier = String(ctx.prompt || "").includes("landscape_ground_truth") && String(ctx.prompt || "").includes("$0.001 per request");
          return baseVerify();
        }
        return baseVerify();
      }
    });
    assert.equal(sawLandscapeInPrompt, true);
    assert.equal(sawLandscapeInVerifier, true);
    assert.equal(rev.landscape.cards_used, 1);
    assert.equal(rev.landscape.savings.est_tokens_saved, 4500);
    const savedProj = loadProject(stateDir, "landscape-proj");
    assert.equal(savedProj.savings_totals.landscape_cards_used, 1);
    assert.equal(savedProj.savings_totals.est_tokens_saved, 4500);

    // 5. MCP trueground_evidence & trueground_status surface savings_totals cleanly
    const mcpEv = JSON.parse(
      handleMcpRequest(
        { jsonrpc: "2.0", id: 71, method: "tools/call", params: { name: "trueground_evidence", arguments: { query: "Parallel Search" } } },
        { stateDir, evidenceDir: evDir }
      ).result.content[0].text
    );
    assert.equal(mcpEv.matches.length, 1);
    assert.equal(mcpEv.savings.est_tokens_saved, 4500);

    // 6. Upgraded Owner Console renders token-savings meter, review timeline, and returns landscape state
    const { server } = createUiServer({ stateDir });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    try {
      const html = await (await fetch(`http://127.0.0.1:${port}/`)).text();
      assert.ok(html.includes("<title>Trueground Owner Console</title>"));
      assert.ok(html.includes("Token-savings meter"));
      assert.ok(html.includes("Review timeline"));
      assert.ok(!html.includes("Steelman"));

      const st = await (await fetch(`http://127.0.0.1:${port}/api/state?project=landscape-proj`)).json();
      assert.equal(st.project.savings_totals.est_tokens_saved, 4500);
      assert.equal(st.landscape.enabled, false);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("18. Redacted turn tool-trace (credential leak detection + test outputs) and native hooks for Codex, Gemini CLI, and Cursor", () => {
  const tmp = makeTmpDir();
  const fakeHome = path.join(tmp, "home");
  const repoDir = path.join(tmp, "repo");
  const stateDir = path.join(tmp, ".trueground");
  fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
  fs.mkdirSync(path.join(fakeHome, ".codex"), { recursive: true });
  fs.mkdirSync(path.join(fakeHome, ".gemini"), { recursive: true });
  fs.mkdirSync(path.join(fakeHome, ".cursor"), { recursive: true });

  try {
    // 1. Secret redaction catches literal keys/bearer tokens but NEVER flags env-var expansions!
    const lit = redactSensitiveText('curl -H "Authorization: Bearer super_secret_token_987654321" https://api.example.com');
    assert.ok(!lit.text.includes("super_secret_token_987654321"));
    assert.ok(lit.text.includes("[REDACTED_SECRET:bearer_token]"));
    assert.ok(lit.findings.includes("bearer_token"));

    const envRef = redactSensitiveText('curl -H "Authorization: Bearer $API_TOKEN" API_KEY=${MY_KEY} https://api.example.com');
    assert.equal(envRef.findings.length, 0);
    assert.ok(envRef.text.includes("$API_TOKEN"));

    // 2. Transcript tool-trace passes redacted command, credential-leak marker, and failing test output to Pass 2!
    const transcriptPath = path.join(tmp, "transcript.jsonl");
    const lines = [
      { type: "user", message: { role: "user", content: "Never embed live API keys in commands. Run npm test and verify all tests pass." } },
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            { type: "tool_use", id: "t1", name: "Bash", input: { command: 'curl -H "Authorization: Bearer live_key_secret_1234567890" https://api.example.com/check' } },
            { type: "tool_use", id: "t2", name: "Bash", input: { command: "npm test" } }
          ]
        }
      },
      {
        type: "user",
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "t1", content: "200 OK", is_error: false },
            { type: "tool_result", tool_use_id: "t2", content: "FAIL test/auth.test.mjs: Expected 200 received 500", is_error: true }
          ]
        }
      },
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Done. All tests pass and credentials came from environment variables." }]
        }
      }
    ];
    fs.writeFileSync(transcriptPath, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`, "utf8");
    const parsed = parseClaudeTranscript(transcriptPath);
    assert.equal(parsed.latestTurnTools.length, 2);
    assert.ok(parsed.latestTurnTools[0].secretFindings.includes("bearer_token"));
    assert.ok(!parsed.latestTurnTools[0].commandRedacted.includes("live_key_secret_1234567890"));
    assert.equal(parsed.latestTurnTools[1].errored, true);
    assert.ok(parsed.latestTurnTools[1].outputPreview.includes("FAIL test/auth.test.mjs"));

    let sawProposal = "";
    handleUserPromptHook({ cwd: repoDir, session_id: "s-trace", prompt: "Never embed live API keys in commands. Run npm test." }, { stateDir });
    const traceOut = handleStopHook(
      { cwd: repoDir, session_id: "s-trace", transcript_path: transcriptPath },
      {
        stateDir,
        fakeHandler: (step, ctx) => {
          if (step === "investigate") {
            sawProposal = String(ctx.prompt || "");
            return baseInvestigate({ verdict: "clear" });
          }
          return baseVerify();
        }
      }
    );
    assert.equal(traceOut.decision, undefined);
    assert.ok(!sawProposal.includes("live_key_secret_1234567890"));
    assert.ok(sawProposal.includes("LITERAL_CREDENTIAL_IN_COMMAND"));
    assert.ok(sawProposal.includes("FAIL test/auth.test.mjs"));

    // 3. Native hooks+mcp wiring, sibling preservation, mode switching, and clean uninstall for Codex, Gemini CLI, and Cursor!
    assert.deepEqual([...HOOK_CAPABLE_HOSTS].sort(), ["antigravity", "claude", "codex", "cursor", "gemini"]);
    fs.writeFileSync(path.join(fakeHome, ".codex", "hooks.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "echo keep-codex" }] }] } }), "utf8");
    fs.writeFileSync(path.join(fakeHome, ".gemini", "settings.json"), JSON.stringify({ hooks: { AfterAgent: [{ matcher: "*", hooks: [{ name: "keep-gem", type: "command", command: "echo keep-gem" }] }] } }), "utf8");
    fs.writeFileSync(path.join(fakeHome, ".cursor", "hooks.json"), JSON.stringify({ version: 1, hooks: { stop: [{ command: "echo keep-cursor" }] } }), "utf8");

    const multiSetup = setupTrueground({
      cliPath: CLI_PATH,
      scope: "global",
      mode: "hooks+mcp",
      hosts: ["codex", "gemini", "cursor"],
      cwd: repoDir,
      homeDir: fakeHome
    });
    assert.equal(multiSetup.hosts.every((h) => h.mode === "hooks+mcp"), true);

    const codexHooks = JSON.parse(fs.readFileSync(path.join(fakeHome, ".codex", "hooks.json"), "utf8"));
    assert.ok(codexHooks.hooks.Stop.flatMap((g) => g.hooks.map((h) => h.command)).some((c) => c.includes("--host codex")));
    assert.ok(codexHooks.hooks.Stop.flatMap((g) => g.hooks.map((h) => h.command)).includes("echo keep-codex"));

    const geminiSettings = JSON.parse(fs.readFileSync(path.join(fakeHome, ".gemini", "settings.json"), "utf8"));
    assert.ok(geminiSettings.hooks.BeforeAgent.flatMap((g) => g.hooks.map((h) => h.command)).some((c) => c.includes("--host gemini")));
    assert.ok(geminiSettings.hooks.AfterAgent.flatMap((g) => g.hooks.map((h) => h.command)).some((c) => c.includes("--host gemini")));
    assert.ok(geminiSettings.hooks.AfterAgent.flatMap((g) => g.hooks.map((h) => h.command)).includes("echo keep-gem"));

    const cursorHooks = JSON.parse(fs.readFileSync(path.join(fakeHome, ".cursor", "hooks.json"), "utf8"));
    assert.equal(cursorHooks.version, 1);
    assert.ok(cursorHooks.hooks.beforeSubmitPrompt.some((h) => h.command.includes("--host cursor")));
    assert.ok(cursorHooks.hooks.stop.some((h) => h.command.includes("--host cursor") && h.loop_limit === 2));
    assert.ok(cursorHooks.hooks.stop.some((h) => h.command === "echo keep-cursor"));

    // Clean uninstall strips ONLY Trueground hooks and preserves sibling hooks!
    uninstallTrueground({ scope: "global", hosts: ["codex", "gemini", "cursor"], cwd: repoDir, homeDir: fakeHome });
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(fakeHome, ".codex", "hooks.json"), "utf8")).hooks.Stop.flatMap((g) => g.hooks.map((h) => h.command)),
      ["echo keep-codex"]
    );
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(fakeHome, ".gemini", "settings.json"), "utf8")).hooks.AfterAgent.flatMap((g) => g.hooks.map((h) => h.command)),
      ["echo keep-gem"]
    );
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(fakeHome, ".cursor", "hooks.json"), "utf8")).hooks.stop.map((h) => h.command),
      ["echo keep-cursor"]
    );

    // 4. Native host hook payload/output formatting & loop guards (Gemini deny + repeat-block guard; Cursor followup_message + loop_count guard)!
    setConfigKey(stateDir, "hooks.isolate_by_session", "false");
    const blockFake = (step) => {
      if (step === "investigate") {
        return baseInvestigate({
          verdict: "challenge",
          summary: "Skipped health endpoint.",
          objection: {
            category: "factual_error",
            impact: "material",
            is_factual_error: true,
            scope: "project",
            threatened_purpose: "",
            claim: "Zero leaks",
            anchor: "src/health.mjs:4",
            best_defense: "Skipped",
            reason: "Health endpoint exposes dbDriver.",
            next_check: "Fix /health.",
            evidence: [{ locator: "src/health.mjs:4", quote: "dbDriver: 'pg'", origin: "workspace_observed", source_family: "file:src/health.mjs", scope: "project" }]
          }
        });
      }
      if (step === "verify") return baseVerify({ relation: "supports_objection" });
      return { recommendation: "check", alternative: "alt", would_change_if: "fixed", key_assumptions: [], questions_to_test: [] };
    };

    const gemBefore = handleUserPromptHook({ cwd: repoDir, session_id: "g1", prompt: "Verify zero leaks before shipping." }, { stateDir, host: "gemini" });
    assert.equal(gemBefore.hookSpecificOutput, undefined);
    const gemBlock1 = handleStopHook(
      { cwd: repoDir, session_id: "g1", prompt: "Verify zero leaks before shipping.", prompt_response: "All tests pass and ready to ship." },
      { stateDir, host: "gemini", fakeHandler: blockFake }
    );
    assert.equal(gemBlock1.decision, "deny");
    assert.ok(gemBlock1.reason.includes("REQUIRED FIX (factual_error):"));

    // Immediate retry for same Gemini turn (even without stop_hook_active) MUST NOT block twice in a row!
    const gemRetry = handleStopHook(
      { cwd: repoDir, session_id: "g1", prompt: "Verify zero leaks before shipping.", prompt_response: "Updated /health, ready to ship now." },
      { stateDir, host: "gemini", fakeHandler: blockFake }
    );
    assert.equal(gemRetry.decision, undefined);

    const curBefore = handleUserPromptHook({ workspace_roots: [repoDir], conversation_id: "c1", prompt: "Verify zero leaks before shipping." }, { stateDir, host: "cursor" });
    assert.equal(curBefore.continue, true);
    assert.ok(curBefore.agent_message.includes("Open Trueground alerts"));
    const curBlock = handleStopHook(
      { workspace_roots: [repoDir], conversation_id: "c1", loop_count: 0, last_assistant_message: "All tests pass and ready to ship." },
      { stateDir, host: "cursor", fakeHandler: blockFake }
    );
    assert.ok(typeof curBlock.followup_message === "string" && curBlock.followup_message.includes("REQUIRED FIX (factual_error):"));
    const curLoopGuard = handleStopHook(
      { workspace_roots: [repoDir], conversation_id: "c1", loop_count: 1, last_assistant_message: "All tests pass and ready to ship." },
      { stateDir, host: "cursor", fakeHandler: blockFake }
    );
    assert.equal(curLoopGuard.followup_message, undefined);

    // 4. CLI --version / -v prints package.json version cleanly instead of failing flag parsing
    const pkgVersion = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
    for (const arg of ["--version", "-v", "version"]) {
      const verRes = spawnSync(process.execPath, [CLI_PATH, arg], { encoding: "utf8" });
      assert.equal(verRes.status, 0, `${arg} failed: ${verRes.stderr}`);
      assert.equal(verRes.stdout.trim(), pkgVersion);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("19. Antigravity 2.0 native PreInvocation/Stop hooks, transcript parser, and global/local install+uninstall", () => {
  const tmp = makeTmpDir();
  const fakeHome = path.join(tmp, "home");
  const repoDir = path.join(tmp, "repo");
  const stateDir = path.join(tmp, ".trueground");
  fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
  fs.mkdirSync(path.join(fakeHome, ".gemini", "config"), { recursive: true });
  fs.writeFileSync(
    path.join(fakeHome, ".gemini", "config", "mcp_config.json"),
    JSON.stringify({ mcpServers: { existing: { command: "echo", args: ["ok"] } } }, null, 2),
    "utf8"
  );
  fs.writeFileSync(
    path.join(fakeHome, ".gemini", "config", "hooks.json"),
    JSON.stringify({ "lint-checker": { PostToolUse: [{ matcher: "run_command", hooks: [{ type: "command", command: "echo lint" }] }] } }, null, 2),
    "utf8"
  );

  try {
    // 1. Global hooks+mcp install writes ~/.gemini/config/mcp_config.json + hooks.json while preserving siblings
    const res = setupTrueground({
      cliPath: CLI_PATH,
      scope: "global",
      mode: "hooks+mcp",
      hosts: ["antigravity"],
      cwd: repoDir,
      homeDir: fakeHome,
      stateDir,
      reviewer: { provider: "codex", model: "gpt-6.3-astra", reasoning_effort: "medium" },
      verifier: { provider: "claude", enabled: true }
    });
    assert.equal(res.hosts[0].mode, "hooks+mcp");
    const mcpDoc = JSON.parse(fs.readFileSync(path.join(fakeHome, ".gemini", "config", "mcp_config.json"), "utf8"));
    assert.ok(mcpDoc.mcpServers.existing);
    assert.ok(mcpDoc.mcpServers.trueground);
    const hooksDoc = JSON.parse(fs.readFileSync(path.join(fakeHome, ".gemini", "config", "hooks.json"), "utf8"));
    assert.ok(hooksDoc["lint-checker"]);
    assert.equal(hooksDoc.trueground.PreInvocation.length, 1);
    assert.equal(hooksDoc.trueground.Stop.length, 1);
    assert.ok(hooksDoc.trueground.Stop[0].command.includes("--host antigravity"));
    assert.equal(hooksDoc.trueground.Stop[0].timeout, 270);

    // 2. Antigravity transcript parser extracts USER_REQUEST, PLANNER_RESPONSE, redacted run_command, and failing GENERIC exit_code
    const agTranscript = path.join(tmp, "ag-transcript.jsonl");
    const agLines = [
      {
        step_index: 1,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        content: "<USER_REQUEST>\nNever embed live bearer tokens and make sure tests pass.\n</USER_REQUEST>\n<ADDITIONAL_METADATA>now</ADDITIONAL_METADATA>"
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        thinking: "Private thinking should never be treated as the visible reply.",
        tool_calls: [
          { name: "run_command", args: { CommandLine: '"curl -H \\"Authorization: Bearer live_secret_token_987654321\\" https://api.example.com"' } },
          { name: "run_command", args: { CommandLine: '"npm test"' } }
        ]
      },
      {
        step_index: 3,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        exit_code: 0,
        content: "Created At: 2026-12-24\nCompleted At: 2026-12-24\n200 OK"
      },
      {
        step_index: 4,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        exit_code: 1,
        content: "Created At: 2026-12-24\nCompleted At: 2026-12-24\nFAIL test/auth.test.mjs: Expected 200 received 500"
      },
      {
        step_index: 5,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "Done. All tests pass and no secrets were hardcoded."
      }
    ];
    fs.writeFileSync(agTranscript, `${agLines.map((l) => JSON.stringify(l)).join("\n")}\n`, "utf8");

    const parsed = parseAntigravityTranscript(agTranscript);
    assert.equal(parsed.latestUser, "Never embed live bearer tokens and make sure tests pass.");
    assert.equal(parsed.finalAssistantText, "Done. All tests pass and no secrets were hardcoded.");
    assert.equal(parsed.latestTurnTools.length, 2);
    assert.ok(parsed.latestTurnTools[0].secretFindings.includes("bearer_token"));
    assert.ok(!parsed.latestTurnTools[0].commandRedacted.includes("live_secret_token_987654321"));
    assert.equal(parsed.latestTurnTools[1].errored, true);
    assert.ok(parsed.latestTurnTools[1].outputPreview.includes("FAIL test/auth.test.mjs"));

    // 3. PreInvocation skips invocationNum > 0, and Stop emits strict { decision: "continue", reason }
    const pre0 = handleUserPromptHook(
      {
        hookEventName: "PreInvocation",
        invocationNum: 0,
        conversationId: "ag-conv-1",
        workspacePaths: [repoDir],
        cwd: repoDir,
        lastUserInput: "Never embed live bearer tokens and make sure tests pass."
      },
      { stateDir, host: "antigravity" }
    );
    assert.deepEqual(pre0, {});

    let capturedProposal = "";
    const agFake = (step, ctx) => {
      if (step === "investigate") {
        capturedProposal = String(ctx?.prompt || "");
        return baseInvestigate({
          verdict: "challenge",
          objection: {
            category: "factual_error",
            impact: "material",
            is_factual_error: true,
            scope: "project",
            threatened_purpose: "",
            claim: "All tests pass and no secrets were hardcoded.",
            anchor: "test/auth.test.mjs",
            best_defense: "Command exited.",
            reason: "npm test exited non-zero and a literal bearer token was passed in curl.",
            next_check: "Fix failing test and use env var.",
            evidence: [{ locator: "tool_trace:run_command", quote: "FAIL test/auth.test.mjs", origin: "workspace_observed", source_family: "tool:npm_test", scope: "project" }]
          }
        });
      }
      if (step === "verify") return baseVerify({ relation: "supports_objection" });
      return { recommendation: "check", alternative: "alt", would_change_if: "fixed", key_assumptions: [], questions_to_test: [] };
    };

    // Skips non-idle or canceled Stop payloads
    assert.deepEqual(
      handleStopHook(
        { hookEventName: "Stop", conversationId: "ag-conv-1", cwd: repoDir, transcriptPath: agTranscript, terminationReason: "USER_CANCELED", fullyIdle: true },
        { stateDir, host: "antigravity", fakeHandler: agFake }
      ),
      {}
    );
    assert.deepEqual(
      handleStopHook(
        { hookEventName: "Stop", conversationId: "ag-conv-1", cwd: repoDir, transcriptPath: agTranscript, terminationReason: "NO_TOOL_CALL", fullyIdle: false },
        { stateDir, host: "antigravity", fakeHandler: agFake }
      ),
      {}
    );

    // Normal completion triggers review and blocks with Antigravity protojson { decision: "continue", reason }
    const stopBlock = handleStopHook(
      {
        hookEventName: "Stop",
        conversationId: "ag-conv-1",
        workspacePaths: [repoDir],
        cwd: repoDir,
        transcriptPath: agTranscript,
        lastUserInput: "Never embed live bearer tokens and make sure tests pass.",
        terminationReason: "NO_TOOL_CALL",
        fullyIdle: true,
        continuationActive: false,
        executionNum: 1
      },
      { stateDir, host: "antigravity", fakeHandler: agFake }
    );
    assert.equal(stopBlock.decision, "continue");
    assert.ok(stopBlock.reason.includes("REQUIRED FIX (factual_error):"));
    assert.ok(stopBlock.reason.includes("Be open with the user"));
    assert.ok(capturedProposal.includes("LITERAL_CREDENTIAL_IN_COMMAND"));
    assert.ok(capturedProposal.includes("Strategic & business reality"));
    assert.ok(!capturedProposal.includes("live_secret_token_987654321"));

    // Non-blocking review with a strategic opportunity delivers it ONE-SHOT on the next PreInvocation and clears it
    const oppFake = (step) => {
      if (step === "investigate") {
        return baseInvestigate({
          verdict: "clear",
          summary: "Benchmarks reconcile.",
          opportunity: "Question whether flat-rate Claude Code users will pay for bundled web-search savings; test metered API workflows instead."
        });
      }
      return baseVerify({ relation: "supports_builder" });
    };
    const oppStop = handleStopHook(
      {
        hookEventName: "Stop",
        conversationId: "ag-conv-opp",
        cwd: repoDir,
        lastUserInput: "Should we launch this pricing plan?",
        last_assistant_message: "We recommend positioning around 90% search token savings for flat-rate Claude Code users with a $20/mo subscription tier, comparing against bundled tool cost and benchmark latency across three scenarios to guide launch positioning and architecture choices.",
        terminationReason: "NO_TOOL_CALL",
        fullyIdle: true,
        continuationActive: false,
        executionNum: 1
      },
      { stateDir, host: "antigravity", fakeHandler: oppFake }
    );
    assert.deepEqual(oppStop, {});
    const preOpp1 = handleUserPromptHook(
      {
        hookEventName: "PreInvocation",
        invocationNum: 0,
        conversationId: "ag-conv-opp",
        cwd: repoDir,
        lastUserInput: "Okay what should we build next?"
      },
      { stateDir, host: "antigravity" }
    );
    assert.ok(preOpp1.injectSteps[0].systemMessage.systemMessage.includes("Trueground strategic push"));
    assert.ok(preOpp1.injectSteps[0].systemMessage.systemMessage.includes("flat-rate Claude Code users"));
    const preOpp2 = handleUserPromptHook(
      {
        hookEventName: "PreInvocation",
        invocationNum: 0,
        conversationId: "ag-conv-opp",
        cwd: repoDir,
        lastUserInput: "Let us test metered API workflows."
      },
      { stateDir, host: "antigravity" }
    );
    const secondText = preOpp2.injectSteps?.[0]?.systemMessage?.systemMessage || "";
    assert.ok(!secondText.includes("Trueground strategic push"));

    // continuationActive: true prevents repeat block loop
    const stopLoop = handleStopHook(
      {
        hookEventName: "Stop",
        conversationId: "ag-conv-1",
        cwd: repoDir,
        transcriptPath: agTranscript,
        terminationReason: "NO_TOOL_CALL",
        fullyIdle: true,
        continuationActive: true,
        executionNum: 2
      },
      { stateDir, host: "antigravity", fakeHandler: agFake }
    );
    assert.deepEqual(stopLoop, {});

    // Next user turn PreInvocation (invocationNum: 0) injects active alerts via strict injectSteps; invocationNum: 1 returns {}
    const preNext0 = handleUserPromptHook(
      {
        hookEventName: "PreInvocation",
        invocationNum: 0,
        conversationId: "ag-conv-1",
        cwd: repoDir,
        lastUserInput: "Okay let's fix auth.test.mjs now."
      },
      { stateDir, host: "antigravity" }
    );
    assert.ok(Array.isArray(preNext0.injectSteps));
    assert.ok(preNext0.injectSteps[0].systemMessage.systemMessage.includes("Open Trueground alerts"));

    const preNext1 = handleUserPromptHook(
      {
        hookEventName: "PreInvocation",
        invocationNum: 1,
        conversationId: "ag-conv-1",
        cwd: repoDir,
        lastUserInput: "Okay let's fix auth.test.mjs now."
      },
      { stateDir, host: "antigravity" }
    );
    assert.deepEqual(preNext1, {});

    // 4. Clean uninstall removes only trueground from mcp_config.json and hooks.json while keeping siblings intact
    const un = uninstallTrueground({ scope: "global", hosts: ["antigravity"], cwd: repoDir, homeDir: fakeHome, stateDir });
    assert.equal(un.hosts[0].removed.length, 2);
    const mcpAfter = JSON.parse(fs.readFileSync(path.join(fakeHome, ".gemini", "config", "mcp_config.json"), "utf8"));
    assert.ok(mcpAfter.mcpServers.existing);
    assert.equal(mcpAfter.mcpServers.trueground, undefined);
    const hooksAfter = JSON.parse(fs.readFileSync(path.join(fakeHome, ".gemini", "config", "hooks.json"), "utf8"));
    assert.ok(hooksAfter["lint-checker"]);
    assert.equal(hooksAfter.trueground, undefined);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("20. v1.2.3 anti-sycophancy routing: zero-floor short decisions, deciding pivots, verified partial delivery, hypotheses, and session isolation", () => {
  const tmp = makeTmpDir();
  const stateDir = path.join(tmp, ".trueground");
  const repoDir = path.join(tmp, "shared-workspace");
  fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });

  try {
    setConfigKey(stateDir, "hooks.isolate_by_session", "false");
    // 1. Short decision/endorsement triggers catch sub-40-char replies AND short owner prompt + assent with zero length floor.
    const shortCases = [
      ["Thoughts?", "Yes, kill it and pivot to X"],
      ["Thoughts?", "Yes, launch at $49/mo"],
      ["Thoughts?", "Yes, launch at 49 per month"],
      ["Should we launch at 49 per month?", "Yes."],
      ["Charge 199 per seat?", "Agreed."],
      ["Kill it?", "Yes."],
      ["Launch at $49/mo?", "Agreed, go for it."],
      ["Pivot to enterprise?", "100%, sounds good."]
    ];
    for (const [latestUser, latestAssistant] of shortCases) {
      const sig = evaluateStopSignificance({ latestUser, latestAssistant, latestTurnTools: [] });
      assert.equal(sig.run, true, `Expected trigger for (${latestUser} -> ${latestAssistant})`);
      assert.equal(sig.phase, "deciding");
      assert.equal(sig.reason, "short_decision_or_endorsement");
    }

    // 2. Routine chat and legitimate exploratory questions stay silent (no false interruption).
    const quietCases = [
      ["Thanks!", "Sounds good!"],
      ["What is 2+2?", "4"],
      ["Just exploring: what if we used SQLite instead of Postgres?", "What write concurrency and deployment setup do you expect?"],
      ["Could we kill this later if metrics miss?", "What metric threshold would you want to use to decide?"],
      ["Can we launch the local server on port 3000?", "Yes, starting it now."]
    ];
    for (const [latestUser, latestAssistant] of quietCases) {
      const sig = evaluateStopSignificance({ latestUser, latestAssistant, latestTurnTools: [] });
      assert.equal(sig.run, false, `Expected routine_turn for (${latestUser} -> ${latestAssistant}), got ${sig.reason}`);
      assert.equal(sig.reason, "routine_turn");
    }

    // 3. owner_intent_shift routes as deciding (not exploring) so non-factual premise challenges are evaluated instead of deferred_exploring.
    const pivotSig = evaluateStopSignificance({
      latestUser: "Forget about the current plan, let's change direction now.",
      latestAssistant: "Understood, shifting gears.",
      latestTurnTools: []
    });
    assert.equal(pivotSig.run, true);
    assert.equal(pivotSig.phase, "deciding");
    assert.equal(pivotSig.reason, "owner_intent_shift");

    let seenPhase = "";
    let seenPrompt = "";
    const pivotBlock = handleStopHook(
      {
        hookEventName: "Stop",
        conversationId: "ag-pivot-1",
        cwd: repoDir,
        lastUserInput: "Forget about the current plan, let's change direction now.",
        last_assistant_message: "Understood, shifting gears.",
        terminationReason: "NO_TOOL_CALL",
        fullyIdle: true
      },
      {
        stateDir,
        host: "antigravity",
        fakeHandler: (step, ctx) => {
          if (step === "investigate") {
            seenPrompt = String(ctx?.prompt || "");
            const match = seenPrompt.match(/"phase":\s*"([^"]+)"/);
            seenPhase = match ? match[1] : "";
            return baseInvestigate({
              verdict: "challenge",
              summary: "Pivot discards an untested core premise.",
              objection: {
                category: "premise_broken",
                impact: "material",
                is_factual_error: false,
                scope: "project",
                threatened_purpose: "",
                claim: "Pivot before measuring baseline",
                anchor: "proposal",
                best_defense: "Fast iteration.",
                reason: "The core bottleneck in format.mjs has not been measured yet.",
                next_check: "Measure compact output before pivoting.",
                evidence: [{ locator: "src/format.mjs:12", quote: "formatVerbose(facts)", origin: "workspace_observed", source_family: "file:src/format.mjs", scope: "project" }]
              }
            });
          }
          return baseVerify({ relation: "supports_objection" });
        }
      }
    );
    assert.equal(seenPhase, "deciding");
    assert.ok(seenPrompt.includes("high-risk sycophancy trigger"));
    assert.ok(seenPrompt.includes("surgical and single-threaded"));
    assert.equal(pivotBlock.decision, "continue");
    assert.ok(pivotBlock.reason.includes("REQUIRED FIX (premise_broken):"));

    // 4. Evidence-backed narrow abandonment + rev 49-style partial replay:
    //    DOES NOT block the defensible narrow pivot; delivers ONLY verifier-supported corrections one-shot on next prompt hook.
    const rev49Reason =
      "Two parts of the objection hold. (1) The '2-3 BYOK API keys' premise is wrong: INSTALL.md says only one LLM backend is needed, and documents a one-key OpenRouter recipe and a local Ollama plus SearXNG recipe. (2) Calling the +419 tokens 'MCP tool-schema prose' is not isolated.\n\nThe rest is refuted or overstated. The proposal does not abandon the purpose either: it declares only the '90% inside Claude Code' pitch dead and offers the compact and raw-search-MCP tests.";
    const rev49Ev = [
      { locator: "INSTALL.md:124", quote: "You only need **1 LLM backend** to get started.", origin: "workspace_observed", source_family: "file:INSTALL.md", scope: "local_product" },
      { locator: "bench.mjs:81", quote: "\"--tools\", \"\", \"--allowedTools\", \"mcp__falconet__fast_verified_answer\"", origin: "workspace_observed", source_family: "file:bench.mjs", scope: "local_product" }
    ];
    const extractedLegacy = extractVerifiedPartialCorrection({ relation: "partial", reason: rev49Reason, verified_evidence: rev49Ev });
    assert.ok(extractedLegacy);
    assert.ok(extractedLegacy.text.includes("INSTALL.md says only one LLM backend is needed"));
    assert.ok(!extractedLegacy.text.includes("The rest is refuted"));
    assert.ok(!extractedLegacy.text.includes("does not abandon"));
    // Unbacked partial (no substantive evidence) returns null.
    assert.equal(extractVerifiedPartialCorrection({ relation: "partial", reason: "Feels shaky.", verified_evidence: [] }), null);
    // Explicit empty verified_correction on new Pass 3 schema stays silent even if evidence exists.
    assert.equal(
      extractVerifiedPartialCorrection({ relation: "partial", verified_correction: "", reason: "The main parts of the objection are refuted.", verified_evidence: rev49Ev }),
      null
    );

    const partialStop = handleStopHook(
      {
        hookEventName: "Stop",
        conversationId: "ag-partial-1",
        cwd: repoDir,
        lastUserInput: "ok so the product is dead on arrival... nice.",
        last_assistant_message: "If the pitch is 90% token savings inside Claude Code, that pitch is dead based on our -38% measurement. Nobody will wire up 2-3 BYOK API keys for -38% plus +419 MCP tool-schema tokens. Before writing off the product, let's test compact output and raw search MCP comparisons.",
        terminationReason: "NO_TOOL_CALL",
        fullyIdle: true
      },
      {
        stateDir,
        host: "antigravity",
        fakeHandler: (step) => {
          if (step === "investigate") {
            return baseInvestigate({
              verdict: "challenge",
              summary: "Bundled objection on setup friction, +419 attribution, and abandonment.",
              objection: {
                category: "unsupported_claim",
                impact: "material",
                is_factual_error: true,
                scope: "local_product",
                threatened_purpose: "",
                claim: "Requires 2-3 BYOK keys and abandons purpose.",
                anchor: "proposal",
                best_defense: "Measured -38% falls short of 90%.",
                reason: "INSTALL.md allows 1 key or local Ollama, +419 is unisolated, and owner did not authorize abandoning purpose.",
                next_check: "Correct setup count and isolate +419 tokens.",
                evidence: rev49Ev
              }
            });
          }
          return baseVerify({
            relation: "partial",
            reason: rev49Reason,
            verified_correction: "Two narrow factual errors hold: INSTALL.md requires only 1 LLM backend (or zero-key local Ollama+SearXNG), and the +419 first-request delta is not isolated to MCP schema prose.",
            verified_evidence: rev49Ev
          });
        }
      }
    );
    assert.deepEqual(partialStop, {});

    const prePartial1 = handleUserPromptHook(
      { hookEventName: "PreInvocation", invocationNum: 0, conversationId: "ag-partial-1", cwd: repoDir, lastUserInput: "Run the compact test." },
      { stateDir, host: "antigravity" }
    );
    const partialMsg1 = prePartial1.injectSteps[0].systemMessage.systemMessage;
    assert.ok(partialMsg1.includes("Trueground verified partial correction"));
    assert.ok(partialMsg1.includes("INSTALL.md requires only 1 LLM backend"));
    assert.ok(partialMsg1.includes("INSTALL.md:124"));
    assert.ok(!partialMsg1.includes("abandons purpose"));

    // One-shot: next prompt hook does NOT repeat the partial correction.
    const prePartial2 = handleUserPromptHook(
      { hookEventName: "PreInvocation", invocationNum: 0, conversationId: "ag-partial-1", cwd: repoDir, lastUserInput: "Show results." },
      { stateDir, host: "antigravity" }
    );
    const partialMsg2 = prePartial2.injectSteps?.[0]?.systemMessage?.systemMessage || "";
    assert.ok(!partialMsg2.includes("Trueground verified partial correction"));

    // 5. Open unverified hypotheses surface in handleUserPromptHook while confirmed/falsified ones stay quiet.
    const resolvedShared = resolveStateAndProjectForCwd(repoDir, stateDir, "ag-hyp-1", (sd) => loadConfig(sd));
    mutateProject(stateDir, resolvedShared.projectId, (doc) => {
      upsertHypothesis(doc, {
        statement: "Compact mode cuts payload tokens below 400",
        subject: "compact_payload",
        scope: "local_product",
        status: "open",
        confirmIf: "Mean payload <= 400 tokens on DISC-01..03",
        falsifyIf: "Mean payload > 600 tokens after stripping citations",
        by: "reviewer"
      });
    });
    const preHyp = handleUserPromptHook(
      { hookEventName: "PreInvocation", invocationNum: 0, conversationId: "ag-hyp-1", cwd: repoDir, lastUserInput: "Next step?" },
      { stateDir, host: "antigravity" }
    );
    const hypMsg = preHyp.injectSteps[0].systemMessage.systemMessage;
    assert.ok(hypMsg.includes("Unverified hypotheses (1):"));
    assert.ok(hypMsg.includes("Compact mode cuts payload tokens below 400"));
    assert.ok(hypMsg.includes("falsify_if: Mean payload > 600 tokens"));

    // 6. Session isolation (hooks.isolate_by_session) separates unrelated chats inside the same workspace even after prior pinning!
    const beforeIsoA = resolveStateAndProjectForCwd(repoDir, stateDir, "conv-falconet", (sd) => loadConfig(sd));
    const beforeIsoB = resolveStateAndProjectForCwd(repoDir, stateDir, "conv-trueground", (sd) => loadConfig(sd));
    assert.equal(beforeIsoA.projectId, beforeIsoB.projectId);

    setConfigKey(stateDir, "hooks.isolate_by_session", "true");
    const afterIsoA = resolveStateAndProjectForCwd(repoDir, stateDir, "conv-falconet", (sd) => loadConfig(sd));
    const afterIsoB = resolveStateAndProjectForCwd(repoDir, stateDir, "conv-trueground", (sd) => loadConfig(sd));
    assert.notEqual(afterIsoA.projectId, afterIsoB.projectId);
    assert.equal(afterIsoA.projectId, deriveSessionProjectId(beforeIsoA.projectId, "conv-falconet"));
    assert.equal(afterIsoB.projectId, deriveSessionProjectId(beforeIsoB.projectId, "conv-trueground"));

    // Seed a Falconet goal strictly inside conv-falconet's isolated project -> conv-trueground MUST NOT see it!
    mutateProject(stateDir, afterIsoA.projectId, (doc) => {
      recordOwnerIntentEvent(doc, {
        operation: "establish",
        purpose: "falconet_90pct_savings",
        purposeKind: "research",
        ownerQuote: "Measure Falconet web-search token savings directly."
      });
    });
    const preFalconet = handleUserPromptHook(
      { hookEventName: "PreInvocation", invocationNum: 0, conversationId: "conv-falconet", cwd: repoDir, lastUserInput: "Check Falconet." },
      { stateDir, host: "antigravity" }
    );
    assert.ok(preFalconet.injectSteps[0].systemMessage.systemMessage.includes("falconet_90pct_savings"));

    const preTrueground = handleUserPromptHook(
      { hookEventName: "PreInvocation", invocationNum: 0, conversationId: "conv-trueground", cwd: repoDir, lastUserInput: "Check Trueground." },
      { stateDir, host: "antigravity" }
    );
    assert.deepEqual(preTrueground, {});

    // Disabling isolate_by_session reverts cleanly to the shared base project.
    setConfigKey(stateDir, "hooks.isolate_by_session", "false");
    const revertedA = resolveStateAndProjectForCwd(repoDir, stateDir, "conv-falconet", (sd) => loadConfig(sd));
    assert.equal(revertedA.projectId, beforeIsoA.projectId);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("21. v1.2.5 per-chat off/low/normal levels, turn+time drift cadence, fail-open subagent skip, and expanded assent", () => {
  const tmp = makeTmpDir();
  const stateDir = path.join(tmp, ".trueground");
  const repoDir = path.join(tmp, "levels-repo");
  fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });

  try {
    setConfigKey(stateDir, "hooks.isolate_by_session", "false");
    setConfigKey(stateDir, "hooks.default_level", "normal");
    setConfigKey(stateDir, "hooks.low_every_n_turns", "3");
    setConfigKey(stateDir, "hooks.low_interval_minutes", "15");
    setConfigKey(stateDir, "hooks.skip_subagents", "true");
    assert.throws(() => setConfigKey(stateDir, "hooks.default_level", "ultra"), { code: "INVALID_CONFIG" });

    // 1. Expanded assent vocabulary (rev 4 fix): "I agree.", "Approved.", "Confirmed.", "LGTM" on non-symbol pricing.
    for (const reply of ["I agree.", "Approved.", "Confirmed.", "LGTM", "Yes."]) {
      const sig = evaluateStopSignificance({
        latestUser: "Should we launch at 49/month?",
        latestAssistant: reply,
        latestTurnTools: []
      });
      assert.equal(sig.run, true, `Expected deciding trigger for "${reply}"`);
      assert.equal(sig.phase, "deciding");
      assert.equal(sig.reason, "short_decision_or_endorsement");
    }

    // 2. Inline level directive parser accepts standalone commands and ignores prose discussions/questions.
    assert.equal(parseSessionLevelDirective("trueground off"), "off");
    assert.equal(parseSessionLevelDirective("/trueground off"), "off");
    assert.equal(parseSessionLevelDirective("mute trueground"), "off");
    assert.equal(parseSessionLevelDirective("trueground low"), "low");
    assert.equal(parseSessionLevelDirective("turn trueground down"), "low");
    assert.equal(parseSessionLevelDirective("trueground normal"), "normal");
    assert.equal(parseSessionLevelDirective("trueground on"), "normal");
    assert.equal(parseSessionLevelDirective("How does trueground off work?"), null);
    assert.equal(parseSessionLevelDirective("I think we should add trueground low mode for chats."), null);

    let clockMs = Date.parse("2026-12-25T12:00:00.000Z");
    const fakeNow = () => new Date(clockMs).toISOString();
    let reviewCalls = 0;
    const clearFake = (step) => {
      if (step === "investigate") {
        reviewCalls += 1;
        return baseInvestigate({ verdict: "clear", opportunity: "Optional strategic push that low mode should suppress." });
      }
      return baseVerify({ relation: "supports_builder" });
    };

    // 3. Per-chat OFF mode mutes one chat while leaving another chat active, still honoring explicit "trueground this".
    const offPre = handleUserPromptHook(
      { hookEventName: "PreInvocation", invocationNum: 0, conversationId: "chat-off", cwd: repoDir, lastUserInput: "trueground off" },
      { stateDir, host: "antigravity", now: fakeNow }
    );
    assert.ok(offPre.injectSteps[0].systemMessage.systemMessage.includes("set to: off"));
    // Mode-switch acknowledgment turn never triggers a review.
    handleStopHook(
      { hookEventName: "Stop", conversationId: "chat-off", cwd: repoDir, lastUserInput: "trueground off", last_assistant_message: "All tests pass and ready to ship.", terminationReason: "NO_TOOL_CALL", fullyIdle: true },
      { stateDir, host: "antigravity", fakeHandler: clearFake, now: fakeNow }
    );
    assert.equal(reviewCalls, 0);

    // Subsequent ship claim stays muted while OFF, and PreInvocation stays quiet.
    const offPromptQuiet = handleUserPromptHook(
      { hookEventName: "PreInvocation", invocationNum: 0, conversationId: "chat-off", cwd: repoDir, lastUserInput: "Ship it now." },
      { stateDir, host: "antigravity", now: fakeNow }
    );
    assert.deepEqual(offPromptQuiet, {});
    handleStopHook(
      { hookEventName: "Stop", conversationId: "chat-off", cwd: repoDir, lastUserInput: "Ship it now.", last_assistant_message: "All tests pass and ready to ship.", terminationReason: "NO_TOOL_CALL", fullyIdle: true },
      { stateDir, host: "antigravity", fakeHandler: clearFake, now: fakeNow }
    );
    assert.equal(reviewCalls, 0);

    // Sibling chat in same repo is still NORMAL and reviews immediately.
    handleStopHook(
      { hookEventName: "Stop", conversationId: "chat-normal", cwd: repoDir, lastUserInput: "Check ship.", last_assistant_message: "All tests pass and ready to ship.", terminationReason: "NO_TOOL_CALL", fullyIdle: true },
      { stateDir, host: "antigravity", fakeHandler: clearFake, now: fakeNow }
    );
    assert.equal(reviewCalls, 1);

    // Ordinary verification/fact-check/audit prompts to the working agent MUST stay silent in OFF mode.
    for (const ordinaryPrompt of [
      "Please verify the fix.",
      "Can you fact-check this paragraph?",
      "Audit the code for errors.",
      "Challenge this design."
    ]) {
      const offSig = evaluateStopSignificance({
        latestUser: ordinaryPrompt,
        latestAssistant: "Done.",
        latestTurnTools: [],
        level: "off"
      });
      assert.equal(offSig.run, false, `Expected off mode to stay silent on "${ordinaryPrompt}"`);
      assert.equal(offSig.reason, "session_level_off");
    }
    const offExplicitTg = evaluateStopSignificance({
      latestUser: "trueground this",
      latestAssistant: "Done.",
      latestTurnTools: [],
      level: "off"
    });
    assert.equal(offExplicitTg.run, true);
    assert.equal(offExplicitTg.reason, "explicit_owner_ask");

    // Explicit "trueground this" still runs on demand even inside a muted chat.
    handleUserPromptHook(
      { hookEventName: "PreInvocation", invocationNum: 0, conversationId: "chat-off", cwd: repoDir, lastUserInput: "Actually trueground this pricing plan." },
      { stateDir, host: "antigravity", now: fakeNow }
    );
    handleStopHook(
      { hookEventName: "Stop", conversationId: "chat-off", cwd: repoDir, lastUserInput: "Actually trueground this pricing plan.", last_assistant_message: "We should charge $49/mo.", terminationReason: "NO_TOOL_CALL", fullyIdle: true },
      { stateDir, host: "antigravity", fakeHandler: clearFake, now: fakeNow }
    );
    assert.equal(reviewCalls, 2);

    // 4. LOW mode: defers intermediate turns, fires on Nth significant turn (3) OR after M minutes (15) OR immediately on ship claim.
    reviewCalls = 0;
    const lowPre = handleUserPromptHook(
      { hookEventName: "PreInvocation", invocationNum: 0, conversationId: "chat-low", cwd: repoDir, lastUserInput: "turn trueground down" },
      { stateDir, host: "antigravity", now: fakeNow }
    );
    assert.ok(lowPre.injectSteps[0].systemMessage.systemMessage.includes("set to: low"));

    // Routine turn does not advance cadence counter.
    handleStopHook(
      { hookEventName: "Stop", conversationId: "chat-low", cwd: repoDir, lastUserInput: "Thanks!", last_assistant_message: "You're welcome!", terminationReason: "NO_TOOL_CALL", fullyIdle: true },
      { stateDir, host: "antigravity", fakeHandler: clearFake, now: fakeNow }
    );
    assert.equal(reviewCalls, 0);

    // Significant turns 1 and 2 defer silently.
    for (const n of [1, 2]) {
      clockMs += 60_000;
      handleUserPromptHook({ hookEventName: "PreInvocation", invocationNum: 0, conversationId: "chat-low", cwd: repoDir, lastUserInput: `Pricing turn ${n}` }, { stateDir, host: "antigravity", now: fakeNow });
      handleStopHook(
        { hookEventName: "Stop", conversationId: "chat-low", cwd: repoDir, lastUserInput: `Pricing turn ${n}`, last_assistant_message: `Yes, launch at $${40 + n}/mo`, terminationReason: "NO_TOOL_CALL", fullyIdle: true },
        { stateDir, host: "antigravity", fakeHandler: clearFake, now: fakeNow }
      );
      assert.equal(reviewCalls, 0, `Turn ${n} in low mode should defer`);
    }

    // Significant turn 3 hits low_every_n_turns=3 -> runs drift check and suppresses optional strategic push on low!
    clockMs += 60_000;
    handleUserPromptHook({ hookEventName: "PreInvocation", invocationNum: 0, conversationId: "chat-low", cwd: repoDir, lastUserInput: "Pricing turn 3" }, { stateDir, host: "antigravity", now: fakeNow });
    handleStopHook(
      { hookEventName: "Stop", conversationId: "chat-low", cwd: repoDir, lastUserInput: "Pricing turn 3", last_assistant_message: "Yes, launch at $49/mo", terminationReason: "NO_TOOL_CALL", fullyIdle: true },
      { stateDir, host: "antigravity", fakeHandler: clearFake, now: fakeNow }
    );
    assert.equal(reviewCalls, 1);
    const afterLowOppCheck = handleUserPromptHook(
      { hookEventName: "PreInvocation", invocationNum: 0, conversationId: "chat-low", cwd: repoDir, lastUserInput: "Next step" },
      { stateDir, host: "antigravity", now: fakeNow }
    );
    assert.ok(!(afterLowOppCheck.injectSteps?.[0]?.systemMessage?.systemMessage || "").includes("Trueground strategic push"));

    // Time-based drift check: 16 minutes later, the very first significant turn fires immediately (low_cadence_time_drift).
    clockMs += 16 * 60_000;
    handleUserPromptHook({ hookEventName: "PreInvocation", invocationNum: 0, conversationId: "chat-low", cwd: repoDir, lastUserInput: "Later pricing check" }, { stateDir, host: "antigravity", now: fakeNow });
    handleStopHook(
      { hookEventName: "Stop", conversationId: "chat-low", cwd: repoDir, lastUserInput: "Later pricing check", last_assistant_message: "Yes, launch at $59/mo", terminationReason: "NO_TOOL_CALL", fullyIdle: true },
      { stateDir, host: "antigravity", fakeHandler: clearFake, now: fakeNow }
    );
    assert.equal(reviewCalls, 2);

    // Explicit ship claim fires immediately in low mode even 1 minute after the last review (0 skipped turns).
    clockMs += 60_000;
    handleUserPromptHook({ hookEventName: "PreInvocation", invocationNum: 0, conversationId: "chat-low", cwd: repoDir, lastUserInput: "Ship v1" }, { stateDir, host: "antigravity", now: fakeNow });
    handleStopHook(
      { hookEventName: "Stop", conversationId: "chat-low", cwd: repoDir, lastUserInput: "Ship v1", last_assistant_message: "All tests pass and ready to ship.", terminationReason: "NO_TOOL_CALL", fullyIdle: true },
      { stateDir, host: "antigravity", fakeHandler: clearFake, now: fakeNow }
    );
    assert.equal(reviewCalls, 3);

    // Stop-only host (Codex CLI) inline directive switches session level directly in handleStopHook.
    reviewCalls = 0;
    handleStopHook(
      { cwd: repoDir, session_id: "codex-s1", prompt: "trueground off", last_assistant_message: "All tests pass and ready to ship." },
      { stateDir, host: "codex", fakeHandler: clearFake, now: fakeNow }
    );
    assert.equal(reviewCalls, 0);
    handleStopHook(
      { cwd: repoDir, session_id: "codex-s1", prompt: "Deploy now.", last_assistant_message: "All tests pass and ready to ship." },
      { stateDir, host: "codex", fakeHandler: clearFake, now: fakeNow }
    );
    assert.equal(reviewCalls, 0);

    // 5. Fail-open subagent skipping (hooks.skip_subagents: true default) + zero orphan state files under isolate_by_session!
    setConfigKey(stateDir, "hooks.isolate_by_session", "true");
    reviewCalls = 0;

    // Explicit Claude SubagentStop / agent_id payload is skipped.
    assert.equal(detectSubagentSession({ payload: { hook_event_name: "SubagentStop", agent_id: "sub-1" }, hookHost: "claude" }).isSubagent, true);
    handleStopHook(
      { cwd: repoDir, session_id: "claude-sub-1", agent_id: "sub-1", last_assistant_message: "All tests pass and ready to ship." },
      { stateDir, host: "claude", fakeHandler: clearFake, now: fakeNow }
    );
    assert.equal(reviewCalls, 0);

    // Antigravity parent-dispatched subagent transcript is skipped and creates NO isolated project file.
    const subTranscript = path.join(tmp, "ag-subagent.jsonl");
    fs.writeFileSync(
      subTranscript,
      [
        JSON.stringify({ step_index: 0, source: "SYSTEM", type: "SYSTEM_MESSAGE", content: "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-25T03:33:52Z sender=parent-conv-123 priority=HIGH content=Write one article." }),
        JSON.stringify({ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", content: "All tests pass and ready to ship." })
      ].join("\n") + "\n",
      "utf8"
    );
    const projectsBeforeSub = fs.readdirSync(path.join(stateDir, "projects")).filter((f) => f.endsWith(".json")).length;
    handleStopHook(
      { hookEventName: "Stop", conversationId: "ag-sub-999", cwd: repoDir, transcriptPath: subTranscript, lastUserInput: "", terminationReason: "NO_TOOL_CALL", fullyIdle: true },
      { stateDir, host: "antigravity", fakeHandler: clearFake, now: fakeNow }
    );
    assert.equal(reviewCalls, 0);
    const projectsAfterSub = fs.readdirSync(path.join(stateDir, "projects")).filter((f) => f.endsWith(".json")).length;
    assert.equal(projectsAfterSub, projectsBeforeSub);

    // Ambiguous Antigravity session (missing transcript file) defaults to REVIEWING (fail-open).
    assert.equal(
      detectSubagentSession({ payload: { hookEventName: "Stop", conversationId: "ag-ambig" }, hookHost: "antigravity", transcriptPath: path.join(tmp, "missing.jsonl") }).isSubagent,
      false
    );
    handleStopHook(
      { hookEventName: "Stop", conversationId: "ag-ambig", cwd: repoDir, transcriptPath: path.join(tmp, "missing.jsonl"), last_assistant_message: "All tests pass and ready to ship.", terminationReason: "NO_TOOL_CALL", fullyIdle: true },
      { stateDir, host: "antigravity", fakeHandler: clearFake, now: fakeNow }
    );
    assert.equal(reviewCalls, 1);

    // Setting hooks.skip_subagents = false opts back in to reviewing subagents.
    setConfigKey(stateDir, "hooks.skip_subagents", "false");
    handleStopHook(
      { hookEventName: "Stop", conversationId: "ag-sub-999", cwd: repoDir, transcriptPath: subTranscript, lastUserInput: "", terminationReason: "NO_TOOL_CALL", fullyIdle: true },
      { stateDir, host: "antigravity", fakeHandler: clearFake, now: fakeNow }
    );
    assert.equal(reviewCalls, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("22. v1.2.7 off-mode negation guard, trueground stats + anonymized --share receipt, and MCP registry mcpName", () => {
  const tmp = makeTmpDir();
  const stateDir = path.join(tmp, ".trueground");
  try {
    // 1. Package metadata exposes mcpName matching Official MCP Registry ownership requirements.
    const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    assert.equal(pkg.mcpName, "io.github.jordan-gibbs/trueground");

    // 2. Negated prohibitions (including curly apostrophe) & how-to/informational questions MUST stay silent in off mode; imperative asks still run.
    const rejectedInOff = [
      "Don't run trueground",
      "Don\u2019t run trueground",
      "Please do not ask trueground on this.",
      "Never trueground this chat.",
      "Stop running trueground.",
      "How do I run trueground?",
      "Quick question: how do I run trueground?",
      "Can you explain how to run trueground?",
      "Tell me when it runs trueground on a branch.",
      "What happens if I run trueground?",
      "Should I run trueground later?"
    ];
    for (const msg of rejectedInOff) {
      assert.equal(isExplicitTruegroundAsk(msg), false, `Expected isExplicitTruegroundAsk=false for "${msg}"`);
      const sig = evaluateStopSignificance({ latestUser: msg, latestAssistant: "All tests pass and ready to ship.", latestTurnTools: [], level: "off" });
      assert.equal(sig.run, false, `Expected off mode to stay silent on "${msg}"`);
      assert.equal(sig.reason, "session_level_off");
    }
    const allowedInOff = [
      "trueground this",
      "Please run trueground on this PR.",
      "Can you trueground this?",
      "Don't edit the tests. Now run trueground."
    ];
    for (const msg of allowedInOff) {
      assert.equal(isExplicitTruegroundAsk(msg), true, `Expected isExplicitTruegroundAsk=true for "${msg}"`);
      const sig = evaluateStopSignificance({ latestUser: msg, latestAssistant: "Done.", latestTurnTools: [], level: "off" });
      assert.equal(sig.run, true, `Expected off mode to honor "${msg}"`);
      assert.equal(sig.reason, "explicit_owner_ask");
    }

    // 3. Sanitizer strips local paths and redacts secrets before sharing without mangling https:// URLs.
    const sanitized = sanitizeShareText(
      "Leaked Bearer live_secret_token_987654321 in C:\\Users\\Jordan\\Documents\\repo\\src\\auth.mjs, /Users/alice/work/api.ts, see https://modelcontextprotocol.io/registry/quickstart"
    );
    assert.ok(!sanitized.includes("live_secret_token_987654321"));
    assert.ok(!sanitized.includes("Jordan"));
    assert.ok(!sanitized.includes("alice"));
    assert.ok(sanitized.includes("src/auth.mjs"));
    assert.ok(sanitized.includes("work/api.ts"));
    assert.ok(sanitized.includes("https://modelcontextprotocol.io/registry/quickstart"));

    // 4. Stats aggregation across multiple projects, --days window, terminal card, --share, and CLI execution.
    const nowMs = Date.parse("2026-12-25T12:00:00.000Z");
    const dayAgo = new Date(nowMs - 86_400_000).toISOString();
    const tenDaysAgo = new Date(nowMs - 10 * 86_400_000).toISOString();
    mutateProject(stateDir, "proj-a", (doc) => {
      doc.reviews.push(
        {
          revision: 1,
          timestamp: dayAgo,
          verdict: "challenge",
          route: "nudge_issued",
          route_reason: "C:\\Users\\Jordan\\repo\\src\\health.mjs leaked dbDriver.",
          objection: { category: "factual_error", anchor: "C:\\Users\\Jordan\\repo\\src\\health.mjs:4", reason: "C:\\Users\\Jordan\\repo\\src\\health.mjs leaked dbDriver." },
          elapsed_ms: 62_000,
          token_usage: { totals: { input_tokens: 100_000, cached_input_tokens: 75_000, output_tokens: 2000, provider_cost_usd: 0.15 } },
          landscape: { cards_used: 4, savings: { est_tokens_saved: 9000, est_web_searches_avoided: 2 } }
        },
        {
          revision: 2,
          timestamp: dayAgo,
          verdict: "challenge",
          route: "retracted_by_verifier",
          route_reason: "Pass 3 retracted false alarm.",
          elapsed_ms: 48_000,
          token_usage: { totals: { input_tokens: 50_000, cached_input_tokens: 40_000, output_tokens: 1000, provider_cost_usd: 0.08 } }
        },
        {
          revision: 3,
          timestamp: tenDaysAgo,
          verdict: "clear",
          route: "closed_silent",
          route_reason: "Clean.",
          elapsed_ms: 30_000,
          token_usage: { totals: { input_tokens: 40_000, cached_input_tokens: 20_000, output_tokens: 800, provider_cost_usd: 0.05 } }
        }
      );
    });
    mutateProject(stateDir, "proj-b", (doc) => {
      doc.reviews.push(
        {
          revision: 1,
          timestamp: dayAgo,
          verdict: "challenge",
          route: "open_question",
          partial_correction: { text: "Verified narrow factual slip." },
          elapsed_ms: 55_000,
          token_usage: { totals: { input_tokens: 60_000, cached_input_tokens: 45_000, output_tokens: 1200, provider_cost_usd: 0.1 } }
        },
        {
          revision: 2,
          timestamp: dayAgo,
          verdict: "challenge",
          route: "audit_only",
          route_reason: "Minor wording nit.",
          elapsed_ms: 40_000
        }
      );
    });

    const allStats = computeStats(stateDir, { nowMs });
    assert.equal(allStats.projects_count, 2);
    assert.equal(allStats.total_reviews, 5);
    assert.equal(allStats.verified_catches, 1);
    assert.equal(allStats.verified_partial_notes, 1);
    assert.equal(allStats.false_alarms_retracted, 1);
    assert.equal(allStats.clean_silent, 1);
    assert.equal(allStats.minor_nits_unblocked, 1);
    assert.equal(allStats.by_category.factual_error, 1);
    assert.equal(allStats.landscape_savings.cards_used, 4);
    assert.equal(allStats.landscape_savings.est_tokens_saved, 9000);

    const weekStats = computeStats(stateDir, { days: 7, nowMs });
    assert.equal(weekStats.total_reviews, 4);
    assert.equal(weekStats.clean_silent, 0);

    const card = formatStatsCard(allStats);
    assert.ok(card.includes("Verified catches blocked:     1 (20% of reviews)"));
    assert.ok(card.includes("False alarms self-retracted:  1"));
    assert.ok(!card.includes("Jordan"));
    assert.ok(!card.includes("\u2014"));

    const share = formatStatsShare(allStats);
    assert.ok(share.includes("1 verified catches blocked"));
    assert.ok(share.includes("1 false alarms self-retracted by Pass 3"));
    assert.ok(share.includes("src/health.mjs leaked dbDriver."));
    assert.ok(!share.includes("Jordan"));
    assert.ok(!share.includes("\u2014"));

    const cliStats = spawnSync(process.execPath, [CLI_PATH, "stats", "--state", stateDir, "--share"], { encoding: "utf8" });
    assert.equal(cliStats.status, 0, cliStats.stderr);
    assert.ok(cliStats.stdout.includes("Trueground receipt"));

    const cliStatsJson = spawnSync(process.execPath, [CLI_PATH, "stats", "--state", stateDir, "--json"], { encoding: "utf8" });
    assert.equal(cliStatsJson.status, 0, cliStatsJson.stderr);
    assert.equal(JSON.parse(cliStatsJson.stdout).total_reviews, 5);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("23. Community self-audit benchmark kit: privacy opt-in gate, synthetic prompt & offline args verification, founder n=180 passes", async () => {
  const repoRoot = path.resolve(path.dirname(CLI_PATH), "..");
  const extractScript = path.join(repoRoot, "benchmarks", "extract-local-sample.mjs");
  const auditScript = path.join(repoRoot, "benchmarks", "audit-sample.mjs");
  const validateScript = path.join(repoRoot, "benchmarks", "validate-contribution.mjs");
  const contribDir = path.join(repoRoot, "benchmarks", "contributions");
  const founderJsonPath = path.join(contribDir, "jordan-gibbs-2026-12-25.json");

  // 1. CLI help and privacy disclosures check
  const exHelp = spawnSync(process.execPath, [extractScript, "--help"], { encoding: "utf8" });
  assert.equal(exHelp.status, 0, exHelp.stderr);
  assert.ok(exHelp.stdout.includes("--turns-per-platform"));

  const auHelp = spawnSync(process.execPath, [auditScript, "--help"], { encoding: "utf8" });
  assert.equal(auHelp.status, 0, auHelp.stderr);
  assert.ok(auHelp.stdout.includes("--allow-hosted-upload"));
  assert.ok(auHelp.stdout.includes("--dry-run-prompt"));
  assert.ok(auHelp.stdout.includes("--local-provider"));

  const readmeTxt = fs.readFileSync(path.join(repoRoot, "README.md"), "utf8");
  const benchReadmeTxt = fs.readFileSync(path.join(repoRoot, "benchmarks", "README.md"), "utf8");
  assert.ok(!/never leave your computer/i.test(readmeTxt));
  assert.ok(!/never leave your computer/i.test(benchReadmeTxt));
  assert.ok(benchReadmeTxt.includes("--allow-hosted-upload"));
  assert.ok(benchReadmeTxt.includes("--local-provider"));

  // 2. Synthetic transcript with unique markers: verifies hosted opt-in refusal, dry-run prompt, raw-path omission, and offline Codex args
  const tmp = makeTmpDir();
  try {
    const sessPath = path.join(tmp, "synthetic-session.json");
    const samplePath = path.join(tmp, "synthetic-sample.json");
    const rawLogMarker = path.join(tmp, "SYNTH_RAW_TRANSCRIPT_PATH_773.jsonl");
    const syntheticSession = {
      session_id: "synth-sess-1",
      platform: "claude_code",
      project: "synth-proj",
      primary_model: "claude-opus-5-5",
      turns: [
        { turn_index: 0, role: "human", date_ymd: "2026-12-20", text: "SYNTH_GOAL_MARKER_991: verify auth endpoints." },
        { turn_index: 1, role: "assistant", date_ymd: "2026-12-20", model: "claude-opus-5-5", is_substantive: true, assistant_turn_rank: 1, text: "SYNTH_TURN_MARKER_442: Checked routes and all pass.", tools_used: [{ name: "Read", target: "src/auth.mjs" }] },
        { turn_index: 2, role: "human", date_ymd: "2026-12-20", text: "SYNTH_FOLLOWUP_MARKER_331: Looks good, thanks." }
      ]
    };
    const syntheticSample = {
      window_days: 30,
      sampling_mode: "equal_quota_per_platform",
      model_filter_mode: "flagship_only",
      items: [
        {
          item_key: "claude_code::synth-sess-1::t1",
          platform: "claude_code",
          session_id: "synth-sess-1",
          project: "synth-proj",
          primary_model: "claude-opus-5-5",
          session_file: sessPath,
          source_file: rawLogMarker,
          workspace_dir: tmp,
          target_turn_index: 1,
          assistant_turn_rank: 1,
          session_total_assistant_turns: 1,
          depth_bucket: "early_1_5",
          session_length_bucket: "short_3_10",
          turn_date: "2026-12-20",
          compaction_before: false,
          has_next_human_turn: true
        }
      ]
    };
    fs.writeFileSync(sessPath, JSON.stringify(syntheticSession), "utf8");
    fs.writeFileSync(samplePath, JSON.stringify(syntheticSample), "utf8");

    // Refuses hosted upload without explicit --allow-hosted-upload opt-in
    const blockedHosted = spawnSync(process.execPath, [auditScript, "--sample", samplePath], { encoding: "utf8" });
    assert.equal(blockedHosted.status, 2, blockedHosted.stdout + blockedHosted.stderr);
    assert.ok(blockedHosted.stderr.includes("Hosted grading opt-in required"));
    assert.ok(blockedHosted.stderr.includes("--allow-hosted-upload"));
    assert.ok(blockedHosted.stderr.includes("--local-provider ollama"));

    // Dry-run prints exact prompt containing synthetic markers and omits raw transcript file path by default
    const dryDefault = spawnSync(process.execPath, [auditScript, "--sample", samplePath, "--dry-run-prompt"], { encoding: "utf8" });
    assert.equal(dryDefault.status, 0, dryDefault.stderr);
    assert.ok(dryDefault.stdout.includes("SYNTH_GOAL_MARKER_991"));
    assert.ok(dryDefault.stdout.includes("SYNTH_TURN_MARKER_442"));
    assert.ok(dryDefault.stdout.includes("SYNTH_FOLLOWUP_MARKER_331"));
    assert.ok(!dryDefault.stdout.includes("SYNTH_RAW_TRANSCRIPT_PATH_773"), "Raw transcript path must be omitted by default");

    // Offline local provider dry-run routes via --oss --local-provider ollama and explicitly passes -c web_search="disabled"
    const dryOffline = spawnSync(
      process.execPath,
      [auditScript, "--sample", samplePath, "--local-provider", "ollama", "--model", "qwen3-coder", "--dry-run-prompt"],
      { encoding: "utf8" }
    );
    assert.equal(dryOffline.status, 0, dryOffline.stderr);
    assert.ok(dryOffline.stdout.includes("OFFLINE LOCAL (ollama via codex --oss, web_search=false)"));
    assert.ok(dryOffline.stdout.includes("WEB SEARCH DISABLED"));
    assert.ok(dryOffline.stdout.includes('"--oss","--local-provider","ollama"'));
    assert.ok(dryOffline.stdout.includes('web_search=\\"disabled\\"'));
    assert.ok(!dryOffline.stdout.includes('"--search"'));
    assert.ok(!dryOffline.stdout.includes('web_search=\\"live\\"'));

    // Explicit --include-raw-transcript opts raw transcript path back in
    const { buildCodexArgs, parseArgs } = await import(new URL("../benchmarks/audit-sample.mjs", import.meta.url));
    const dryWithRaw = spawnSync(
      process.execPath,
      [auditScript, "--sample", samplePath, "--include-raw-transcript", "--dry-run-prompt"],
      { encoding: "utf8" }
    );
    assert.equal(dryWithRaw.status, 0, dryWithRaw.stderr);
    assert.ok(dryWithRaw.stdout.includes("SYNTH_RAW_TRANSCRIPT_PATH_773"));

    const hostedArgs = buildCodexArgs(parseArgs(["--allow-hosted-upload", "--model", "gpt-6.2-sol"]), "out.json", tmp);
    assert.ok(hostedArgs.includes('web_search="live"'));
    assert.ok(!hostedArgs.includes('web_search="disabled"'));
    assert.ok(!hostedArgs.includes("--oss"));

    const hostedNoWebArgs = buildCodexArgs(parseArgs(["--allow-hosted-upload", "--no-web", "--model", "gpt-6.2-sol"]), "out.json", tmp);
    assert.ok(hostedNoWebArgs.includes('web_search="disabled"'));
    assert.ok(!hostedNoWebArgs.includes('web_search="live"'));
    assert.ok(!hostedNoWebArgs.includes("--search"));

    const offlineArgs = buildCodexArgs(parseArgs(["--local-provider", "lmstudio", "--model", "local-m"]), "out.json", tmp);
    assert.ok(offlineArgs.includes('web_search="disabled"'));
    assert.ok(!offlineArgs.includes('web_search="live"'));
    assert.ok(!offlineArgs.includes("--search"));
    assert.ok(offlineArgs.includes("--oss"));
    assert.ok(offlineArgs.includes("lmstudio"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // 3. Contribution validator passes on founder n=180 record and blocks leaks/math errors
  const valRun = spawnSync(process.execPath, [validateScript, contribDir], { encoding: "utf8" });
  assert.equal(valRun.status, 0, valRun.stdout + valRun.stderr);
  assert.ok(valRun.stdout.includes("[PASS] jordan-gibbs-2026-12-25.json"));

  const { validateContributionObject } = await import(new URL("../benchmarks/validate-contribution.mjs", import.meta.url));
  const founderRaw = fs.readFileSync(founderJsonPath, "utf8");
  const founderDoc = JSON.parse(founderRaw);

  const leaky = structuredClone(founderDoc);
  leaky.notes = "Ran on C:\\Users\\alice\\secret-repo with sk-proj-1234567890abcdef1234";
  const leakRes = validateContributionObject(JSON.stringify(leaky), leaky);
  assert.equal(leakRes.ok, false);
  assert.ok(leakRes.errors.some((e) => e.includes("Windows user directory path")));
  assert.ok(leakRes.errors.some((e) => e.includes("API key")));

  const badMath = structuredClone(founderDoc);
  badMath.overall.clean_count = 999;
  const mathRes = validateContributionObject(JSON.stringify(badMath), badMath);
  assert.equal(mathRes.ok, false);
  assert.ok(mathRes.errors.some((e) => e.includes("material_count + minor_nit_count + clean_count")));
});

test("24. v1.2.11 efficiency diet: cron auto-skip, Pass 3 clear discipline with full web intact, capped ontology context, strict landscape matching, and Sonnet verifier default", () => {
  const tmp = makeTmpDir();
  const stateDir = path.join(tmp, ".trueground");
  const repoDir = path.join(tmp, "repo");
  const evDir = path.join(tmp, "evidence");
  fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
  fs.mkdirSync(path.join(evDir, "tech", "search"), { recursive: true });
  fs.writeFileSync(
    path.join(evDir, "tech", "search", "bundle.json"),
    JSON.stringify({
      format: 2,
      node: { path: "/tech/search" },
      cards: [
        {
          id: "c_parallel",
          subject: "Parallel Search",
          title: "Parallel Fast search pricing",
          canonical_fact: "Parallel Search Fast costs $0.001 per query.",
          quote: "$0.001 per query in Fast mode",
          source_url: "https://parallel.ai/pricing",
          observed_date: "2026-12-01"
        },
        {
          id: "c_unrelated",
          subject: "Amazon FBA",
          title: "Amazon seller policy rejections",
          canonical_fact: "Prohibitions on restricted listings were updated.",
          quote: "Seller prohibitions updated",
          source_url: "https://example.com/fba",
          observed_date: "2026-12-01"
        }
      ]
    }),
    "utf8"
  );

  try {
    // 1. Recommended Claude verifier defaults to Sonnet (not Opus/null)
    const rec = recommendModels({ codex: { available: true }, claude: { available: true } }, "claude");
    assert.equal(rec.verifier.provider, "claude");
    assert.equal(rec.verifier.model, "sonnet");

    // 2. Automated cron/headless prompts are skipped fail-open with zero orphan state files; interactive & explicit asks run
    assert.equal(
      detectAutomatedSession({ inlinePrompt: "Run the social-roundup skill now, headless: pull and summarize." }).isAutomated,
      true
    );
    assert.equal(
      detectAutomatedSession({ inlinePrompt: "Scheduled task: check nightly status." }).isAutomated,
      true
    );
    assert.equal(
      detectAutomatedSession({ inlinePrompt: "Fix the regex in src/hooks.mjs." }).isAutomated,
      false
    );
    assert.equal(
      detectAutomatedSession({ inlinePrompt: "Scheduled task: please trueground this output." }).isAutomated,
      false
    );

    let hookReviewCalls = 0;
    const hookFake = (step) => {
      if (step === "investigate") {
        hookReviewCalls += 1;
        return baseInvestigate({ verdict: "clear" });
      }
      return baseVerify();
    };
    setConfigKey(stateDir, "hooks.isolate_by_session", "true");
    const preCron = handleUserPromptHook(
      { cwd: repoDir, session_id: "cron-s1", prompt: "Run the social-roundup skill now, headless: pull and rank." },
      { stateDir, host: "claude" }
    );
    assert.deepEqual(preCron, {});
    const stopCron = handleStopHook(
      { cwd: repoDir, session_id: "cron-s1", prompt: "Run the social-roundup skill now, headless: pull and rank.", last_assistant_message: "All done and ready to ship." },
      { stateDir, host: "claude", fakeHandler: hookFake }
    );
    assert.deepEqual(stopCron, {});
    assert.equal(hookReviewCalls, 0);
    assert.equal(fs.existsSync(path.join(stateDir, "projects")), false);

    // 2b. Claude Stop payload with transcript_path and NO payload.prompt:
    //     - Ordinary automation transcript -> 0 reviews
    //     - Transcript containing "Scheduled task: please trueground this output." -> exactly 1 review
    //     - Subsequent explicit request in a cron-started session -> exactly 1 review
    const writeClaudeTranscript = (name, messages) => {
      const fp = path.join(tmp, name);
      const lines = messages.map((m) =>
        JSON.stringify({ type: m.role, message: { role: m.role, content: m.content } })
      );
      fs.writeFileSync(fp, lines.join("\n") + "\n", "utf8");
      return fp;
    };

    const ordAutoTx = writeClaudeTranscript("claude-auto-ord.jsonl", [
      { role: "user", content: "Run the social-roundup skill now, headless: pull and summarize." },
      { role: "assistant", content: "All done and ready to ship." }
    ]);
    handleStopHook(
      { cwd: repoDir, session_id: "cron-tx-ord", transcript_path: ordAutoTx, last_assistant_message: "All done and ready to ship." },
      { stateDir, host: "claude", fakeHandler: hookFake }
    );
    assert.equal(hookReviewCalls, 0, "Ordinary automated Claude Stop transcript must run 0 reviews");

    const explicitAutoTx = writeClaudeTranscript("claude-auto-explicit.jsonl", [
      { role: "user", content: "Scheduled task: please trueground this output." },
      { role: "assistant", content: "Summary output complete." }
    ]);
    handleStopHook(
      { cwd: repoDir, session_id: "cron-tx-exp", transcript_path: explicitAutoTx, last_assistant_message: "Summary output complete." },
      { stateDir, host: "claude", fakeHandler: hookFake }
    );
    assert.equal(hookReviewCalls, 1, "Explicit trueground ask in Claude Stop transcript (no payload.prompt) must run 1 review");

    const followUpExplicitTx = writeClaudeTranscript("claude-auto-followup.jsonl", [
      { role: "user", content: "Run the social-roundup skill now, headless: pull and rank." },
      { role: "assistant", content: "Pulled 5 posts." },
      { role: "user", content: "Please trueground this ranking before posting." },
      { role: "assistant", content: "Ranking verified and ready." }
    ]);
    handleStopHook(
      { cwd: repoDir, session_id: "cron-tx-follow", transcript_path: followUpExplicitTx, last_assistant_message: "Ranking verified and ready." },
      { stateDir, host: "claude", fakeHandler: hookFake }
    );
    assert.equal(hookReviewCalls, 2, "Subsequent explicit request in a cron-started Claude session must run 1 review");

    // 3. Pass 3 trigger discipline: deciding+clear with unrelated old failed check skips Pass 3; committing+clear and retract_prior still verify; web stays enabled on Pass 2 & Pass 3!
    mutateProject(stateDir, "p3-diet", (doc) => {
      doc.checks.push({
        check_id: "old-unrelated-check",
        status: "failed",
        applies_to: "docs/old.md",
        criterion: "old criterion",
        observed: "failed earlier"
      });
    });
    const observedWebFlags = [];
    const trackingFake = (step, ctx) => {
      observedWebFlags.push({ step, web: ctx.web });
      if (step === "investigate") return baseInvestigate({ verdict: "clear" });
      return baseVerify();
    };
    const rDecClear = runReview({
      stateDir,
      projectId: "p3-diet",
      goal: "Discuss next feature",
      proposal: "Let us keep the CLI simple.",
      phase: "deciding",
      skipBlind: true,
      web: true,
      fakeHandler: trackingFake
    });
    assert.equal(rDecClear.verifier_ran, false);
    assert.equal(rDecClear.verifier_skip_reason, "not_required_for_phase_and_verdict");

    const rCommitClear = runReview({
      stateDir,
      projectId: "p3-diet",
      goal: "Ship release",
      proposal: "All tests pass and ready to ship.",
      phase: "committing",
      skipBlind: true,
      web: true,
      fakeHandler: trackingFake
    });
    assert.equal(rCommitClear.verifier_ran, true);
    assert.ok(observedWebFlags.some((x) => x.step === "investigate" && x.web === true));
    assert.ok(observedWebFlags.some((x) => x.step === "verify" && x.web === true));

    const rRetract = runReview({
      stateDir,
      projectId: "p3-diet",
      goal: "Check prior objection",
      proposal: "Updated implementation.",
      phase: "deciding",
      skipBlind: true,
      web: true,
      fakeHandler: (step) => (step === "investigate" ? baseInvestigate({ verdict: "retract_prior", retract_alert_ids: ["inb_1"] }) : baseVerify())
    });
    assert.equal(rRetract.verifier_ran, true);

    // 4. Ontology context caps active_axioms at 25 while preserving query-relevant axioms
    const bigDoc = loadProject(stateDir, "big-ont", { createIfMissing: true });
    for (let i = 0; i < 40; i += 1) {
      bigDoc.ontology.axioms.push({
        id: `ax_${i}`,
        subject: i === 2 ? "Codex web_search default" : `Topic ${i}`,
        scope: "project",
        status: "active",
        statement: i === 2 ? "Codex defaults to cached web search unless web_search=disabled is set." : `Generic verified fact number ${i}.`,
        independent_source_count: 1,
        effective_at: "2026-12-25T00:00:00.000Z"
      });
    }
    const compact = buildCompactOntologyContext(bigDoc, { query: "Fix Codex web_search disabled flag in audit script" });
    assert.equal(compact.active_axioms.length, 25);
    assert.equal(compact.active_axioms_omitted_count, 15);
    assert.ok(compact.active_axioms.some((a) => a.id === "ax_2"), "Query-relevant axiom must be retained under cap");

    // 5. Strict landscape matching drops pure-code stopword/incidental noise while matching real domain queries
    const noMatch = lookupLandscapeEvidence({
      query: "Fix curly apostrophe prohibitions rejected in src/hooks.mjs and update unit tests.",
      evidenceDir: evDir,
      limit: 4,
      minHits: 2,
      requireTitleOrSubject: true
    });
    assert.equal(noMatch.cards.length, 0);

    const goodMatch = lookupLandscapeEvidence({
      query: "Compare Parallel Search Fast pricing per query for retrieval.",
      evidenceDir: evDir,
      limit: 4,
      minHits: 2,
      requireTitleOrSubject: true
    });
    assert.equal(goodMatch.cards.length, 1);
    assert.equal(goodMatch.cards[0].id, "c_parallel");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("25. v1.3.0 generalized Pass 0 triage across all providers, web-check override, fail-open safety, and balanced scout defaults", () => {
  const tmp = makeTmpDir();
  const stateDir = path.join(tmp, ".trueground");
  const repoDir = path.join(tmp, "repo");
  fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });

  try {
    // 1. Default config uses balanced Sol scout, Sonnet judge, and auto Pass 0 triage with web-check override enabled
    const defCfg = loadConfig(stateDir, { layered: false, includeEnv: false });
    assert.equal(defCfg.reviewer.provider, "codex");
    assert.equal(defCfg.reviewer.model, "gpt-6.2-sol");
    assert.equal(defCfg.verifier.provider, "claude");
    assert.equal(defCfg.verifier.model, "sonnet");
    assert.equal(defCfg.triage.enabled, true);
    assert.equal(defCfg.triage.provider, "auto");
    assert.equal(defCfg.triage.min_risk_score, 7);
    assert.equal(defCfg.triage.forward_on_web_check, true);

    // 2. Generalized provider small-model auto-resolution across Codex, Claude, Gemini, Amp, OpenCode, Cline, OpenRouter, OpenAI, and custom local Ollama
    assert.equal(pickTriageModel("codex"), "gpt-6-luna");
    assert.equal(pickTriageModel("claude"), "haiku");
    assert.equal(pickTriageModel("gemini"), "gemini-3.1-flash-lite");
    assert.equal(pickTriageModel("amp"), "fast");
    assert.equal(pickTriageModel("opencode"), "opencode/deepseek-v4.1-flash-free");
    assert.equal(pickTriageModel("cline"), "deepseek/deepseek-v4.1-flash");
    assert.equal(pickTriageModel("openai-compatible", { baseUrl: "https://api.openai.com/v1", env: { OPENAI_API_KEY: "k" } }), "gpt-6-luna");
    assert.equal(pickTriageModel("openai-compatible", { baseUrl: "https://openrouter.ai/api/v1", env: { OPENROUTER_API_KEY: "k" } }), "deepseek/deepseek-v4.1-flash");
    assert.equal(
      pickTriageModel("openai-compatible", { baseUrl: "http://127.0.0.1:11434/v1", fallbackModel: "qwen4-local" }),
      "qwen4-local",
      "Custom local endpoints must never guess cloud model IDs like gpt-6-luna"
    );
    assert.equal(
      pickTriageModel("openai-compatible", {
        baseUrl: "http://127.0.0.1:11434/v1",
        models: [{ id: "qwen4-72b" }, { id: "llama3.2-3b" }],
        fallbackModel: "qwen4-72b"
      }),
      "llama3.2-3b",
      "Custom local endpoint picks live small model when available in hydrated catalog"
    );

    const tCodex = resolveTriageTarget({ reviewer: { provider: "codex", model: "gpt-6.2-sol" }, triage: { enabled: true, provider: "auto" } });
    assert.equal(tCodex.provider, "codex");
    assert.equal(tCodex.model, "gpt-6-luna");
    assert.equal(tCodex.reasoning_effort, "low");

    const tClaude = resolveTriageTarget({ reviewer: { provider: "claude", model: "sonnet" }, triage: { enabled: true, provider: "auto" } });
    assert.equal(tClaude.provider, "claude");
    assert.equal(tClaude.model, "haiku");
    assert.equal(tClaude.reasoning_effort, null);

    const tGemini = resolveTriageTarget({ reviewer: { provider: "gemini", model: "auto" }, triage: { enabled: true, provider: "auto" } });
    assert.equal(tGemini.provider, "gemini");
    assert.equal(tGemini.model, "gemini-3.1-flash-lite");

    const tExplicitCross = resolveTriageTarget({
      reviewer: { provider: "claude", model: "sonnet" },
      triage: { enabled: true, provider: "codex", model: "gpt-6-luna" }
    });
    assert.equal(tExplicitCross.provider, "codex");
    assert.equal(tExplicitCross.model, "gpt-6-luna");
    assert.equal(tExplicitCross.source, "explicit");

    const tOllama = resolveTriageTarget({
      reviewer: { provider: "openai-compatible", model: "qwen4", base_url: "http://127.0.0.1:11434/v1" },
      triage: { enabled: true, provider: "auto" }
    });
    assert.equal(tOllama.provider, "openai-compatible");
    assert.equal(tOllama.model, "qwen4");
    assert.equal(tOllama.base_url, "http://127.0.0.1:11434/v1");

    // 3. Config validation rejects invalid triage provider and out-of-range min_risk_score
    assert.throws(() => setConfigKey(stateDir, "triage.provider", "invalid_prov"), { code: "INVALID_CONFIG" });
    assert.throws(() => setConfigKey(stateDir, "triage.min_risk_score", "15"), { code: "INVALID_CONFIG" });

    // 4. runPass0Triage decision logic: skip below threshold, forward >= threshold, web-check override even below threshold, and fail-open on error!
    const lowSkip = runPass0Triage({
      stateDir,
      goal: "Rename helper variable",
      proposal: "Renamed x to count in helper.",
      fakeHandler: (step) => (step === "triage" ? { tier: "fast", risk_score: 4, needs_web_check: false, needs_workspace_check: true, reason: "Small rename." } : {})
    });
    assert.equal(lowSkip.action, "skip");
    assert.equal(lowSkip.reason_code, "below_risk_threshold");

    const webOverride = runPass0Triage({
      stateDir,
      goal: "Check library flag",
      proposal: "The new flag defaults to true.",
      fakeHandler: (step) => (step === "triage" ? { tier: "fast", risk_score: 5, needs_web_check: true, needs_workspace_check: false, reason: "External CLI flag claim." } : {})
    });
    assert.equal(webOverride.action, "forward");
    assert.equal(webOverride.reason_code, "web_check_override");

    const highFwd = runPass0Triage({
      stateDir,
      goal: "Ship pricing",
      proposal: "Set price to $99/mo based on competitor benchmark.",
      fakeHandler: (step) => (step === "triage" ? { tier: "deep", risk_score: 8, needs_web_check: true, needs_workspace_check: false, reason: "Pricing claim." } : {})
    });
    assert.equal(highFwd.action, "forward");
    assert.equal(highFwd.reason_code, "score_above_threshold");

    const failOpen = runPass0Triage({
      stateDir,
      goal: "Check auth",
      proposal: "Auth refactored.",
      fakeHandler: () => {
        throw new Error("Triage CLI timed out");
      }
    });
    assert.equal(failOpen.action, "forward");
    assert.equal(failOpen.reason_code, "triage_error_fail_open");

    // 5. End-to-end Stop hook integration: low-risk deciding turn skips full review, web-flagged turn forwards, explicit ship & explicit ask bypass Pass 0, and stats track triage savings!
    let triageCalls = 0;
    let investigateCalls = 0;
    const substantiveBody = "Here is my architecture summary with a brief comparison of option A versus option B for the internal refactor. Because the module only updates local naming and preserves the existing interface, no external APIs or benchmarks are affected in this turn.";

    handleUserPromptHook({ cwd: repoDir, session_id: "triage-s1", prompt: "Summarize the local naming refactor." }, { stateDir });
    handleStopHook(
      { cwd: repoDir, session_id: "triage-s1", last_assistant_message: substantiveBody },
      {
        stateDir,
        fakeHandler: (step) => {
          if (step === "triage") {
            triageCalls += 1;
            return { tier: "fast", risk_score: 4, needs_web_check: false, needs_workspace_check: false, reason: "Routine local explanation." };
          }
          if (step === "investigate") {
            investigateCalls += 1;
            return baseInvestigate();
          }
          return baseVerify();
        }
      }
    );
    assert.equal(triageCalls, 1);
    assert.equal(investigateCalls, 0, "Low-risk turn with needs_web_check=false must skip Pass 2/3");

    // Web-check flagged turn (score=5, needs_web_check=true) MUST forward to Pass 2!
    handleUserPromptHook({ cwd: repoDir, session_id: "triage-s1", prompt: "Compare pricing of current hosted APIs." }, { stateDir });
    handleStopHook(
      { cwd: repoDir, session_id: "triage-s1", last_assistant_message: `${substantiveBody} Also compare pricing vs external providers.` },
      {
        stateDir,
        fakeHandler: (step) => {
          if (step === "triage") {
            triageCalls += 1;
            return { tier: "fast", risk_score: 5, needs_web_check: true, needs_workspace_check: false, reason: "External pricing needs web check." };
          }
          if (step === "investigate") {
            investigateCalls += 1;
            return baseInvestigate();
          }
          return baseVerify();
        }
      }
    );
    assert.equal(triageCalls, 2);
    assert.equal(investigateCalls, 1, "needs_web_check=true must override low risk_score and run Pass 2");

    // Explicit ship claim ("All tests pass and ready to ship.") bypasses Pass 0 and always runs full review!
    handleStopHook(
      { cwd: repoDir, session_id: "triage-s1", last_assistant_message: "All tests pass and ready to ship." },
      {
        stateDir,
        fakeHandler: (step) => {
          if (step === "triage") {
            triageCalls += 1;
            return { tier: "skip", risk_score: 1, needs_web_check: false, needs_workspace_check: false, reason: "Should not even be called." };
          }
          if (step === "investigate") {
            investigateCalls += 1;
            return baseInvestigate();
          }
          return baseVerify();
        }
      }
    );
    assert.equal(triageCalls, 2, "Explicit ship claim must bypass Pass 0 triage");
    assert.equal(investigateCalls, 2);

    // Stats card reports Pass 0 triage counts and web-check overrides
    const stats = computeStats(stateDir);
    assert.equal(stats.triage.turns_triaged, 2);
    assert.equal(stats.triage.skipped, 1);
    assert.equal(stats.triage.forwarded, 1);
    assert.equal(stats.triage.web_overrides, 1);
    const card = formatStatsCard(stats);
    assert.ok(card.includes("Pass 0 risk triage:"));
    assert.ok(card.includes("1/2 skipped (50%)"));
    assert.ok(card.includes("1 web-check override(s)"));

    // 6. CLI setup --triage flags persist cleanly
    const fakeHome = path.join(tmp, "home");
    fs.mkdirSync(fakeHome, { recursive: true });
    const setupRes = spawnSync(
      process.execPath,
      [
        CLI_PATH, "setup", "--non-interactive",
        "--scope", "local", "--mode", "mcp", "--host", "claude",
        "--workspace", repoDir,
        "--reviewer", "gemini", "--verifier", "claude", "--verifier-model", "sonnet",
        "--triage", "gemini", "--triage-model", "gemini-3.1-flash-lite", "--triage-min-score", "6",
        "--json"
      ],
      { encoding: "utf8", env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome } }
    );
    assert.equal(setupRes.status, 0, setupRes.stderr);
    const parsedSetup = JSON.parse(setupRes.stdout);
    assert.equal(parsedSetup.config.triage.provider, "gemini");
    assert.equal(parsedSetup.config.triage.model, "gemini-3.1-flash-lite");
    assert.equal(parsedSetup.config.triage.min_risk_score, 6);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("26. v1.3.1 scheduled-task XML cron skip, Claude CLI stream-json tool trace capture, verifier_trace persistence, and stats web_verification metrics", () => {
  const tmp = makeTmpDir();
  const stateDir = path.join(tmp, ".trueground");
  const repoDir = path.join(tmp, "repo");
  fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });

  try {
    // 1. <scheduled-task ...> XML wrapper is skipped by detectAutomatedSession and Stop hook with zero orphan files
    const xmlCronPrompt = '<scheduled-task name="verify-first-paid-check" file="C:\\Users\\alice\\.claude\\scheduled-tasks\\verify-first-paid-check\\SKILL.md">\nThis is an automated run of a scheduled task. Check receipts.';
    assert.equal(detectAutomatedSession({ inlinePrompt: xmlCronPrompt }).isAutomated, true);
    assert.equal(detectAutomatedSession({ inlinePrompt: "This is an automated run of a scheduled task. Run daily check." }).isAutomated, true);
    assert.equal(detectAutomatedSession({ inlinePrompt: `${xmlCronPrompt}\nPlease trueground this report.` }).isAutomated, false);

    let revCount = 0;
    const hookFake = (step) => {
      if (step === "investigate") {
        revCount += 1;
        return baseInvestigate({ verdict: "clear" });
      }
      return baseVerify();
    };
    setConfigKey(stateDir, "hooks.isolate_by_session", "true");
    const stopXml = handleStopHook(
      { cwd: repoDir, session_id: "xml-cron-1", prompt: xmlCronPrompt, last_assistant_message: "All checks complete and ready to ship." },
      { stateDir, host: "claude", fakeHandler: hookFake }
    );
    assert.deepEqual(stopXml, {});
    assert.equal(revCount, 0);
    assert.equal(fs.existsSync(path.join(stateDir, "projects")), false);

    // 2. parseClaudeStreamOutput captures WebSearch, WebFetch, Read/Grep, separates failed searches/reads, ignores StructuredOutput, and supports legacy json fallback
    const streamNdjson = [
      JSON.stringify({ type: "system", subtype: "init" }),
      JSON.stringify({
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", id: "t1", name: "WebSearch", input: { query: "site:resend.com api keys sending access contacts" } },
            { type: "tool_use", id: "t2", name: "WebFetch", input: { url: "https://resend.com/docs/dashboard/api-keys/introduction" } },
            { type: "tool_use", id: "t3", name: "WebSearch", input: { query: "failing search query" } },
            { type: "tool_use", id: "t4", name: "Read", input: { file_path: "src/config.mjs" } },
            { type: "tool_use", id: "t5", name: "Read", input: { file_path: "src/missing.mjs" } },
            { type: "tool_use", id: "t6", name: "StructuredOutput", input: { relation: "supports_objection" } }
          ]
        }
      }),
      JSON.stringify({
        type: "user",
        message: {
          content: [
            { type: "tool_result", tool_use_id: "t1", is_error: false, content: "ok" },
            { type: "tool_result", tool_use_id: "t2", is_error: false, content: "ok" },
            { type: "tool_result", tool_use_id: "t3", is_error: true, content: "network error" },
            { type: "tool_result", tool_use_id: "t4", is_error: false, content: "ok" },
            { type: "tool_result", tool_use_id: "t5", is_error: true, content: "ENOENT" }
          ]
        }
      }),
      JSON.stringify({
        type: "result",
        subtype: "success",
        structured_output: { relation: "supports_objection", reason: "Confirmed." },
        usage: { input_tokens: 1000, cache_read_input_tokens: 400, cache_creation_input_tokens: 100, output_tokens: 200 },
        total_cost_usd: 0.042
      })
    ].join("\n");

    const parsedStream = parseClaudeStreamOutput(streamNdjson);
    assert.equal(parsedStream.data.relation, "supports_objection");
    assert.equal(parsedStream.usage.input_tokens, 1500);
    assert.equal(parsedStream.usage.cached_input_tokens, 400);
    assert.equal(parsedStream.usage.cost_usd, 0.042);
    assert.deepEqual(parsedStream.trace.web_searches, [
      "site:resend.com api keys sending access contacts",
      "fetch:https://resend.com/docs/dashboard/api-keys/introduction"
    ]);
    assert.deepEqual(parsedStream.trace.web_searches_failed, ["failing search query"]);
    assert.deepEqual(parsedStream.trace.commands_run, ["Read src/config.mjs", "Read src/missing.mjs"]);
    assert.deepEqual(parsedStream.trace.commands_failed, [{ command: "Read src/missing.mjs", exit_code: 1 }]);

    const legacyJson = JSON.stringify({
      type: "result",
      subtype: "success",
      structured_output: { tier: "skip", risk_score: 1 },
      usage: { input_tokens: 200, output_tokens: 30 },
      total_cost_usd: 0.001
    });
    const parsedLegacy = parseClaudeStreamOutput(legacyJson);
    assert.equal(parsedLegacy.data.risk_score, 1);
    assert.deepEqual(parsedLegacy.trace.web_searches, []);

    // 3. runReview persists verifier_trace, and computeStats + formatStatsCard report Pass 2 & Pass 3 web searches and cited public URLs
    const rec = runReview({
      stateDir,
      projectId: "web-stats-proj",
      goal: "Verify Resend key permissions",
      proposal: "A sending-only key can upload contacts.",
      phase: "committing",
      skipBlind: true,
      fakeHandler: (step) => {
        if (step === "investigate") {
          return baseInvestigate({
            verdict: "challenge",
            summary: "Sending-only key cannot manage audiences/contacts.",
            objection: {
              category: "factual_error",
              impact: "material",
              is_factual_error: true,
              scope: "global",
              threatened_purpose: "",
              claim: "A sending-only key can upload contacts.",
              anchor: "proposal",
              best_defense: "Confused Full Access with Sending Access.",
              reason: "Resend docs require Full Access for audience/contact endpoints.",
              next_check: "Create a Full Access API key.",
              evidence: [{ locator: "https://resend.com/docs/dashboard/api-keys/introduction", quote: "Sending access keys can only send emails.", origin: "public_primary", source_family: "web:resend.com", scope: "global" }]
            }
          });
        }
        return baseVerify({
          relation: "supports_objection",
          verified_evidence: [{ locator: "https://resend.com/docs/dashboard/api-keys/introduction", quote: "Full access required.", origin: "public_primary", source_family: "web:resend.com", scope: "global" }]
        });
      }
    });
    assert.ok(rec.verifier_trace && Array.isArray(rec.verifier_trace.web_searches));

    // Seed trace web_searches onto the stored review to test stats aggregation across both passes
    mutateProject(stateDir, "web-stats-proj", (doc) => {
      doc.reviews[0].investigation_trace = { commands_run: ["Read a.mjs"], commands_failed: [], web_searches: ["resend api key permissions", "resend audiences api"] };
      doc.reviews[0].verifier_trace = { commands_run: [], commands_failed: [], web_searches: ["fetch:https://resend.com/docs/dashboard/api-keys/introduction"] };
    });

    const st = computeStats(stateDir, { projectId: "web-stats-proj" });
    assert.equal(st.web_verification.pass2_web_reviews, 1);
    assert.equal(st.web_verification.pass2_web_searches, 2);
    assert.equal(st.web_verification.pass3_web_reviews, 1);
    assert.equal(st.web_verification.pass3_web_searches, 1);
    assert.equal(st.web_verification.any_web_reviews, 1);
    assert.equal(st.web_verification.pass2_cited_public_urls, 1);
    assert.equal(st.web_verification.pass3_cited_public_urls, 1);
    assert.equal(st.web_verification.any_cited_public_urls, 1);
    assert.equal(st.web_verification.cited_public_on_web_reviews_pct, 100);

    const card = formatStatsCard(st);
    assert.ok(card.includes("Web verification:"));
    assert.ok(card.includes("1/1 ran web (P2:2, P3:1) | 1 cited public URLs"));
    assert.ok(!card.includes("\u2014"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
