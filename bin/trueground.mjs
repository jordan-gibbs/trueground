#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";
import {
  HOOK_CAPABLE_HOSTS,
  SUPPORTED_HOSTS,
  detectEnvironment,
  recommendCrossVendorPanel,
  recommendModels,
  setupTrueground,
  uninstallTrueground
} from "../src/adapters.mjs";
import { hydrateModelCatalog, parseOverseerList, readCachedModelCatalog, resolveTriageTarget } from "../src/catalog.mjs";
import {
  getConfigPath,
  loadConfig,
  resetConfig,
  saveConfig,
  setConfigKey
} from "../src/config.mjs";
import { handleStopHook, handleUserPromptHook } from "../src/hooks.mjs";
import { recordOwnerIntentEvent } from "../src/intent.mjs";
import { startMcpServer } from "../src/mcp.mjs";
import {
  DECISION_STATUSES,
  buildCompactOntologyContext,
  recordLivingDecision,
  retireAxiom,
  upsertAxiom,
  upsertHypothesis
} from "../src/ontology.mjs";
import { runReview } from "../src/review.mjs";
import { computeStats, formatStatsCard, formatStatsShare } from "../src/stats.mjs";
import { lookupLandscapeEvidence, resolveLandscapeEndpoint } from "../src/landscape.mjs";
import { detectProviders, resolveProviderEntrypoint } from "../src/runtime.mjs";
import {
  TruegroundError,
  defaultGlobalStateDir,
  deriveProjectIdFromCwd,
  findWorkspaceRoot,
  listProjects,
  loadProject,
  mutateProject,
  nowIso
} from "../src/store.mjs";
import { runDecisionWatches, searchLocalEvidence } from "../src/watch.mjs";
import { startUiServer } from "../ui/server.mjs";

const BOOL_FLAGS = new Set([
  "json", "web", "no-web", "live", "skip-blind", "skip-verifier", "no-verifier", "no-triage",
  "require-clear", "no-toast", "non-interactive", "clean-legacy", "smoke",
  "allow-agent-model-override", "no-agent-model-override", "refresh", "all", "here", "share", "panel", "help", "h", "version", "v", "V"
]);
const REPEAT_FLAGS = new Set([
  "constraint", "premise", "alternative", "match", "scope-match", "exclude", "query", "exempt", "host", "overseer", "overseers"
]);

function parseCliArgs(argv) {
  const args = [...argv];
  const command = args[0] && !args[0].startsWith("-") ? args.shift() : "help";
  const subcommand =
    (command === "hook" || command === "config") && args[0] && !args[0].startsWith("-")
      ? args.shift()
      : null;
  const positionals = [];
  const flags = {};
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i];
    if (!tok.startsWith("-")) {
      positionals.push(tok);
      continue;
    }
    const eqIdx = tok.indexOf("=");
    if (eqIdx > 0) {
      const key = tok.slice(0, eqIdx).replace(/^-+/, "");
      const val = tok.slice(eqIdx + 1);
      if (REPEAT_FLAGS.has(key)) {
        if (!Array.isArray(flags[key])) flags[key] = [];
        flags[key].push(val);
      } else {
        flags[key] = val;
      }
      continue;
    }
    const key = tok.replace(/^-+/, "");
    if (BOOL_FLAGS.has(key)) {
      flags[key] = true;
      continue;
    }
    const val = args[i + 1];
    if (val === undefined) throw new TruegroundError("MISSING_FLAG_VALUE", `Flag "--${key}" requires a value.`, 2);
    i += 1;
    if (REPEAT_FLAGS.has(key)) {
      if (!Array.isArray(flags[key])) flags[key] = [];
      flags[key].push(val);
    } else {
      flags[key] = val;
    }
  }
  return { command, subcommand, positionals, flags };
}

function resolveStateDir(flags, scope = null) {
  if (flags.state) return path.resolve(flags.state);
  if (process.env.TRUEGROUND_STATE) return path.resolve(process.env.TRUEGROUND_STATE);
  if (scope === "global") return defaultGlobalStateDir();
  if (scope === "local") return path.join(findWorkspaceRoot(process.cwd()).root, ".trueground");
  const { localStateDir } = findWorkspaceRoot(process.cwd());
  if (localStateDir) return localStateDir;
  return defaultGlobalStateDir();
}

function parseHostsFlag(raw, fallbackHosts) {
  if (!raw) return fallbackHosts;
  const list = (Array.isArray(raw) ? raw : [raw])
    .flatMap((v) => String(v).split(","))
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (list.includes("all")) return fallbackHosts.length > 0 ? fallbackHosts : [...SUPPORTED_HOSTS];
  return list;
}

function printHelp() {
  console.log([
    "Trueground - Independent read-only oversight, epistemic memory, and ground-truth checks for AI agents",
    "",
    "Usage: trueground <command> [options]",
    "",
    "Onboarding & Configuration:",
    "  detect      Detect installed agent CLIs, hosts, usable models, and recommended setup (--json)",
    "  models      Hydrate and list usable December 2026 models per CLI/API provider (--refresh --all --provider <name> --json)",
    "  setup       Interactive or --non-interactive setup (global or local; supports --panel, --overseers, --strategy)",
    "  config      Inspect or edit settings: config show | get <key> | set <key> <value> | reset",
    "  doctor      Verify Node, config, providers, and wired hosts (--smoke runs a quick self-check)",
    "  uninstall   Remove Trueground hooks, MCP entries, and prompt blocks (--scope global|local)",
    "",
    "Oversight & Epistemic Memory:",
    "  review      Run blind Pass 1 -> read-only Pass 2 (single or multi-vendor --overseers) -> Pass 3 verifier",
    "  status      Show active intent, open alerts, failed checks, decisions, axioms, hypotheses, and token savings",
    "  stats       Show local catches, Pass 3 retractions, latency, caching, and anonymized --share receipt",
    "  intent      Owner-only: establish, add_purpose, pivot, temp_exception, end_exception, revoke_purpose",
    "  ontology    View, add, or retire verified axioms and view obsolete premises",
    "  hypothesis  Pre-register or update a testable hypothesis with confirm/falsify criteria",
    "  decide      Record, approve, reaffirm, or retire a living decision linked to premises",
    "  watch       Check active living decisions against local evidence snapshots or --live web",
    "  resolve     Owner-only: resolve/withdraw an inbox alert or approve a draft decision",
    "  inbox       Show open owner inbox alerts across all projects or one project",
    "  evidence    Search local evidence snapshots and optional opt-in hosted landscape",
    "  ui          Launch localhost Owner Console (default port 4318)",
    "  mcp         Start JSON-RPC 2.0 stdio MCP server",
    "  hook        Internal hook runner: hook user-prompt | hook stop",
    "",
    "Options:",
    "  -v, --version  Print installed Trueground version",
    "  -h, --help     Show this help message"
  ].join("\n"));
}

function formatReviewHuman(r) {
  const lines = [
    `Trueground Review [rev ${r.revision}] | ${r.reviewer}${r.verifier ? ` + ${r.verifier}` : ""} | ${r.elapsed_ms}ms (${r.calls} calls)`,
    `Route: ${r.route} | Verdict: ${r.verdict}`
  ];
  if (r.panel) {
    lines.push(`Panel (${r.panel.strategy}, ${r.panel.agreement}, vendors=${r.panel.vendors.join("+")}): ${r.panel.overseers.map((o) => `${o.id}=${o.verdict}`).join(" | ")}`);
  }
  if (r.blind_opinion) {
    lines.push(`Blind opinion: ${r.blind_opinion.recommendation}`);
    lines.push(`Strongest alternative: ${r.blind_opinion.alternative}`);
    lines.push(`Would change if: ${r.blind_opinion.would_change_if}`);
  }
  lines.push(`Summary: ${r.summary}`);
  if (r.objection && r.verdict === "challenge") {
    lines.push(`Objection (${r.objection.category} | ${r.objection.impact}): ${r.objection.reason}`);
    if (r.objection.best_defense) lines.push(`Best defense: ${r.objection.best_defense}`);
    if (r.objection.next_check) lines.push(`Next check: ${r.objection.next_check}`);
  }
  if (r.opportunity) lines.push(`Opportunity: ${r.opportunity}`);
  if (r.verifier_result) {
    lines.push(`Verifier (${r.verifier_result.relation}): ${r.verifier_result.reason}`);
  }
  const d = r.ontology_delta;
  lines.push(
    `Ontology: axioms +${d.axioms_added.length}/-${d.axioms_retired.length} | hypotheses +${d.hypotheses_added.length}/upd:${d.hypotheses_updated.length} | failed_checks=${d.checks_failed.length} | reopened_decisions=${d.decisions_reopened.length} | notes=${(d.research_notes_saved || []).length}`
  );
  if (r.token_usage?.totals && (r.token_usage.totals.input_tokens > 0 || r.token_usage.totals.output_tokens > 0)) {
    const t = r.token_usage.totals;
    lines.push(`Tokens: in=${t.input_tokens} (cached=${t.cached_input_tokens}) | out=${t.output_tokens}${t.provider_cost_usd ? ` | cost=$${t.provider_cost_usd}` : ""}`);
  }
  if (r.landscape && r.landscape.cards_used > 0) {
    const s = r.landscape.savings;
    lines.push(`Landscape: ${r.landscape.cards_used} verified card(s) in ${r.landscape.elapsed_ms}ms | est. ~${(s?.est_tokens_saved || 0).toLocaleString()} tokens & ${s?.est_web_searches_avoided || 0} web search(es) saved`);
  }
  return lines.join("\n");
}

async function runInteractiveSetup(env, cliPath, flags) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log("Trueground interactive setup");
    console.log(`Detected providers: ${Object.entries(env.providers).filter(([, v]) => v.available).map(([k]) => k).join(", ") || "none"}`);
    console.log(`Detected hosts: ${env.detected_hosts.join(", ") || "none"}`);
    console.log(`Recommended: ${env.recommended.note}\n`);

    const ask = async (label, defVal) => {
      const ans = (await rl.question(`${label} [${defVal}]: `)).trim();
      return ans || defVal;
    };

    const scope = await ask("Install scope (global or local)", flags.scope || env.recommended.scope);
    const defaultHosts = env.detected_hosts.length > 0 ? env.detected_hosts.join(",") : "claude";
    const hostInput = await ask(`Host agent(s) (${SUPPORTED_HOSTS.join(",")})`, flags.host ? String(flags.host) : defaultHosts);
    const chosenHosts = parseHostsFlag(hostInput, env.recommended.hosts);
    const hostRec = recommendModels(env.providers, chosenHosts[0] || "claude");
    const defaultMode = chosenHosts.some((h) => HOOK_CAPABLE_HOSTS.has(h)) ? "hooks+mcp" : "prompt+mcp";
    const mode = await ask("Integration mode (hooks+mcp, prompt+mcp, or mcp)", flags.mode || defaultMode);
    const revProvider = await ask(
      "Reviewer provider (codex, claude, gemini, opencode, copilot, cursor-agent, amp, cline, pi, openai-compatible)",
      flags.reviewer || hostRec.reviewer.provider
    );
    const revSample = env.models?.[revProvider]?.models?.slice(0, 5)?.join(", ");
    if (revSample) console.log(`  Detected/catalog ${revProvider} models: ${revSample}`);
    const revDefaultModel = revProvider === hostRec.reviewer.provider
      ? (hostRec.reviewer.model || env.models?.[revProvider]?.recommended || "")
      : (env.models?.[revProvider]?.recommended || "");
    const revDefaultEffort = revProvider === hostRec.reviewer.provider ? (hostRec.reviewer.reasoning_effort || "") : "";
    const revModel = await ask("Reviewer model (blank for provider default)", flags.model || revDefaultModel);
    const revEffort = await ask("Reviewer effort (low, medium, high, or blank)", flags.effort || revDefaultEffort);
    const verProvider = await ask(
      "Pass 3 verifier provider (claude, codex, gemini, opencode, copilot, cursor-agent, amp, cline, pi, openai-compatible, or none)",
      flags.verifier || hostRec.verifier.provider || "none"
    );
    const verSample = verProvider !== "none" ? env.models?.[verProvider]?.models?.slice(0, 5)?.join(", ") : null;
    if (verSample) console.log(`  Detected/catalog ${verProvider} models: ${verSample}`);
    const verDefaultModel = verProvider === hostRec.verifier.provider ? (hostRec.verifier.model || "") : "";
    const verModel = verProvider !== "none"
      ? await ask("Verifier model (blank for provider default)", flags["verifier-model"] || verDefaultModel)
      : "";
    const webAns = await ask("Enable live web search during reviews (true or false)", flags["no-web"] ? "false" : "true");

    return setupTrueground({
      cliPath,
      scope,
      mode,
      hosts: chosenHosts,
      cwd: flags.workspace ? path.resolve(flags.workspace) : process.cwd(),
      stateDir: flags.state ? path.resolve(flags.state) : null,
      reviewer: {
        provider: revProvider,
        model: revModel || null,
        reasoning_effort: revEffort || null,
        web: webAns.toLowerCase() !== "false",
        ...(flags["base-url"] ? { base_url: flags["base-url"] } : {}),
        ...(flags["api-key-env"] ? { api_key_env: flags["api-key-env"] } : {})
      },
      overseers: [],
      verifier: {
        provider: verProvider,
        model: verModel || null,
        ...(flags["verifier-base-url"]
          ? { base_url: flags["verifier-base-url"] }
          : (verProvider === "openai-compatible" && flags["base-url"] ? { base_url: flags["base-url"] } : {})),
        ...(flags["verifier-api-key-env"]
          ? { api_key_env: flags["verifier-api-key-env"] }
          : (verProvider === "openai-compatible" && flags["api-key-env"] ? { api_key_env: flags["api-key-env"] } : {})),
        enabled: verProvider !== "none"
      },
      evidenceDir: flags["evidence-dir"] || null,
      allowAgentModelOverride: Boolean(flags["allow-agent-model-override"]) && !flags["no-agent-model-override"],
      cleanLegacy: Boolean(flags["clean-legacy"])
    });
  } finally {
    rl.close();
  }
}

async function main() {
  const { command, subcommand, positionals, flags } = parseCliArgs(process.argv.slice(2));
  if (command === "version" || flags.version || flags.v || flags.V) {
    const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    if (flags.json) {
      console.log(JSON.stringify({ name: pkg.name, version: pkg.version }, null, 2));
    } else {
      console.log(pkg.version);
    }
    return;
  }
  if (command === "help" || flags.help || flags.h) {
    printHelp();
    return;
  }

  if (command === "hook") {
    let rawStdin = "";
    try {
      rawStdin = fs.readFileSync(0, "utf8");
    } catch {
      rawStdin = "";
    }
    let payload = {};
    try {
      const cleaned = rawStdin.replace(/^\uFEFF/, "").trim();
      payload = cleaned ? JSON.parse(cleaned) : {};
    } catch {
      payload = {};
    }
    try {
      const explicitState = flags.state || process.env.TRUEGROUND_STATE || null;
      const hookHost = flags.host ? parseHostsFlag(flags.host, [])[0] : null;
      const out =
        subcommand === "user-prompt"
          ? handleUserPromptHook(payload, { stateDir: explicitState, host: hookHost })
          : subcommand === "stop"
            ? handleStopHook(payload, { stateDir: explicitState, host: hookHost })
            : {};
      if (out && Object.keys(out).length > 0) {
        process.stdout.write(`${JSON.stringify(out)}\n`);
      }
    } catch {
      // Hooks strictly fail open so host agents are never bricked.
    }
    return;
  }

  const cliPath = fileURLToPath(import.meta.url);

  if (command === "detect") {
    const hostHint = flags.host ? parseHostsFlag(flags.host, [])[0] : null;
    const env = detectEnvironment({ cwd: flags.workspace || process.cwd(), primaryHostOverride: hostHint });
    if (flags.json) {
      console.log(JSON.stringify(env, null, 2));
    } else {
      const availProv = Object.entries(env.providers).filter(([, v]) => v.available).map(([k, v]) => `${k}(${v.version || v.mode})`).join(", ") || "none";
      console.log(`Node: ${env.node} (${env.platform})`);
      console.log(`Workspace root: ${env.workspace_root}`);
      console.log(`Providers: ${availProv}`);
      console.log(`Detected hosts: ${env.detected_hosts.join(", ") || "none"}`);
      for (const [prov, info] of Object.entries(env.models || {})) {
        console.log(`Models [${prov}] (${info.source}): ${info.models.slice(0, 6).join(", ")}`);
      }
      console.log(`Recommendation: ${env.recommended.note}`);
      if (env.recommended.triage?.enabled) {
        console.log(`Pass 0 triage: auto (${env.recommended.triage.resolved_provider}${env.recommended.triage.resolved_model ? `:${env.recommended.triage.resolved_model}` : ""}, min_score=${env.recommended.triage.min_risk_score}, web_override=true)`);
      }
      console.log(`Suggested setup: ${env.recommended.command}`);
      if (env.recommended.panel_command) {
        console.log(`Multi-vendor panel: ${env.recommended.panel_command}`);
      }
      console.log("Tip: run 'trueground models --refresh' to live-hydrate all usable CLI and API models.");
    }
    return;
  }

  if (command === "models") {
    const targetState = resolveStateDir(flags, flags.scope || null);
    const cfgForModels = loadConfig(targetState);
    const providers = detectProviders();
    const catalog = hydrateModelCatalog({
      stateDir: targetState,
      providers,
      providerFilter: flags.provider || null,
      refresh: Boolean(flags.refresh),
      liveHttp: Boolean(flags.refresh || flags["base-url"] || cfgForModels.reviewer?.base_url),
      baseUrl: flags["base-url"] || cfgForModels.reviewer?.base_url || null,
      apiKeyEnv: flags["api-key-env"] || cfgForModels.reviewer?.api_key_env || null,
      resolveEntry: resolveProviderEntrypoint
    });
    if (flags.json) {
      console.log(JSON.stringify(catalog, null, 2));
    } else {
      console.log(`Trueground Model Catalog (${catalog.catalog_date}, hydrated=${catalog.hydrated_at}${catalog.from_cache ? ", cached" : ", fresh"})`);
      const entries = Object.entries(catalog.providers).filter(([, v]) => flags.all || flags.provider || v.available);
      if (entries.length === 0) {
        console.log("No installed providers detected. Pass --all to view the full December 2026 baseline catalog.");
      } else {
        for (const [name, p] of entries) {
          const status = p.available ? (p.authenticated === false ? "installed (login required)" : `ready${p.version ? ` ${p.version}` : ""}`) : "not installed";
          console.log(`\n${name} | ${p.display_name} [${status}] | source=${p.source}`);
          console.log(`  Recommended: ${p.recommended || "provider default"}${p.triage_recommended ? ` | Pass 0 triage: ${p.triage_recommended}` : ""}${p.efforts.length ? ` | efforts: ${p.efforts.join(", ")}` : ""}`);
          const shown = p.models.slice(0, 12).map((m) => (m.live ? `${m.id}*` : m.id)).join(", ");
          console.log(`  Models (${p.total_models}): ${shown}${p.total_models > 12 ? ", ..." : ""}`);
          if (!p.available) console.log(`  Install: ${p.install_hint}`);
        }
        console.log("\n(* = live-detected from local CLI/API; pass --refresh to re-probe or --all for all 10 providers)");
      }
    }
    return;
  }

  if (command === "setup" || command === "install") {
    const env = detectEnvironment({ cwd: flags.workspace || process.cwd() });
    const hasExplicitFlags = Boolean(
      flags["non-interactive"] || flags.scope || flags.mode || flags.host || flags.reviewer || flags.model || flags.verifier || flags["no-verifier"] || flags.triage || flags["triage-model"] || flags["no-triage"] || flags.panel || flags.overseer || flags.overseers
    );
    let out;
    if (!hasExplicitFlags && process.stdin.isTTY && !flags.json) {
      out = await runInteractiveSetup(env, cliPath, flags);
    } else {
      const scope = flags.scope || env.recommended.scope;
      const hosts = parseHostsFlag(flags.host, env.recommended.hosts);
      const hostRec = recommendModels(env.providers, hosts[0] || "claude");
      const mode = flags.mode || (hosts.includes("claude") ? "hooks+mcp" : "prompt+mcp");
      const rawOverseerFlags = [...(flags.overseer || []), ...(flags.overseers || [])];
      const explicitOverseers = rawOverseerFlags.length > 0
        ? parseOverseerList(rawOverseerFlags)
        : (flags.panel ? recommendCrossVendorPanel(env.providers, hosts[0] || "claude", env.models) : null);
      const revProv = flags.reviewer || explicitOverseers?.[0]?.provider || hostRec.reviewer.provider;
      const revModel = flags.model !== undefined
        ? (flags.model === "default" ? null : flags.model)
        : (explicitOverseers?.[0]?.model !== undefined
            ? explicitOverseers[0].model
            : (flags.reviewer && flags.reviewer !== hostRec.reviewer.provider ? null : hostRec.reviewer.model));
      const revEffort = flags.effort !== undefined
        ? (flags.effort === "none" ? null : flags.effort)
        : (explicitOverseers?.[0]?.reasoning_effort !== undefined
            ? explicitOverseers[0].reasoning_effort
            : (flags.reviewer && flags.reviewer !== hostRec.reviewer.provider ? null : hostRec.reviewer.reasoning_effort));
      const verDisabled = Boolean(flags["no-verifier"] || flags.verifier === "none");
      const verProv = verDisabled ? "none" : (flags.verifier || hostRec.verifier.provider);
      const verModel = flags["verifier-model"] !== undefined
        ? (flags["verifier-model"] === "default" ? null : flags["verifier-model"])
        : (flags.verifier && flags.verifier !== hostRec.verifier.provider ? null : hostRec.verifier.model);

      out = setupTrueground({
        cliPath,
        scope,
        mode,
        hosts,
        cwd: flags.workspace ? path.resolve(flags.workspace) : process.cwd(),
        stateDir: flags.state ? path.resolve(flags.state) : null,
        reviewer: {
          provider: revProv,
          model: revModel,
          reasoning_effort: revEffort,
          web: flags["no-web"] ? false : true,
          ...(flags["base-url"] ? { base_url: flags["base-url"] } : {}),
          ...(flags["api-key-env"] ? { api_key_env: flags["api-key-env"] } : {})
        },
        overseers: explicitOverseers !== null ? explicitOverseers : (flags.reviewer ? [] : null),
        overseerStrategy: flags.strategy || null,
        verifier: {
          provider: verProv,
          model: verModel,
          ...(flags["verifier-effort"] ? { reasoning_effort: flags["verifier-effort"] } : {}),
          ...(flags["verifier-base-url"]
            ? { base_url: flags["verifier-base-url"] }
            : (verProv === "openai-compatible" && flags["base-url"] ? { base_url: flags["base-url"] } : {})),
          ...(flags["verifier-api-key-env"]
            ? { api_key_env: flags["verifier-api-key-env"] }
            : (verProv === "openai-compatible" && flags["api-key-env"] ? { api_key_env: flags["api-key-env"] } : {})),
          enabled: !verDisabled
        },
        triage: {
          enabled: !(flags["no-triage"] || flags.triage === "none"),
          ...(flags.triage ? { provider: flags.triage } : {}),
          ...(flags["triage-model"] !== undefined ? { model: flags["triage-model"] === "default" ? null : flags["triage-model"] } : {}),
          ...(flags["triage-effort"] !== undefined ? { reasoning_effort: flags["triage-effort"] === "none" ? null : flags["triage-effort"] } : {}),
          ...(flags["triage-min-score"] !== undefined ? { min_risk_score: Number(flags["triage-min-score"]) } : {}),
          ...(flags["triage-base-url"] ? { base_url: flags["triage-base-url"] } : {}),
          ...(flags["triage-api-key-env"] ? { api_key_env: flags["triage-api-key-env"] } : {})
        },
        evidenceDir: flags["evidence-dir"] || null,
        allowAgentModelOverride: Boolean(flags["allow-agent-model-override"]) && !flags["no-agent-model-override"],
        cleanLegacy: Boolean(flags["clean-legacy"])
      });
    }
    if (flags.json) {
      console.log(JSON.stringify(out, null, 2));
    } else {
      console.log(`Trueground configured (${out.scope}, mode=${out.mode})`);
      console.log(`Config: ${out.config_path}`);
      console.log(`Reviewer: ${out.config.reviewer.provider}${out.config.reviewer.model ? `:${out.config.reviewer.model}` : ""} (web=${out.config.reviewer.web})`);
      if (Array.isArray(out.config.overseers) && out.config.overseers.length > 0) {
        console.log(`Overseer panel (${out.config.overseer_strategy}): ${out.config.overseers.map((o) => `${o.provider}${o.model ? `:${o.model}` : ""}`).join(", ")}`);
      }
      console.log(`Verifier: ${out.config.verifier.enabled ? `${out.config.verifier.provider}${out.config.verifier.model ? `:${out.config.verifier.model}` : ""}` : "disabled"}`);
      const resolvedSetupTriage = resolveTriageTarget(out.config);
      console.log(`Pass 0 triage: ${resolvedSetupTriage.enabled ? `${resolvedSetupTriage.provider}${resolvedSetupTriage.model ? `:${resolvedSetupTriage.model}` : ""} (${resolvedSetupTriage.source}, min_score=${out.config.triage?.min_risk_score ?? 7}, web_override=${out.config.triage?.forward_on_web_check !== false})` : "disabled"}`);
      if (out.gitignore?.updated) {
        console.log(`Gitignore: added .trueground/ to ${out.gitignore.file}`);
      }
      for (const h of out.hosts) {
        console.log(`Host ${h.host} (${h.mode}): ${h.changes.map((c) => `${c.kind} -> ${c.file}`).join(", ")}`);
        for (const w of h.warnings) console.log(`  Note: ${w}`);
      }
    }
    return;
  }

  if (command === "uninstall") {
    const scope = flags.scope || "global";
    const hosts = flags.host ? parseHostsFlag(flags.host, [...SUPPORTED_HOSTS]) : null;
    const out = uninstallTrueground({
      scope,
      hosts,
      cwd: flags.workspace ? path.resolve(flags.workspace) : process.cwd(),
      stateDir: flags.state ? path.resolve(flags.state) : null,
      cleanLegacy: Boolean(flags["clean-legacy"])
    });
    if (flags.json) {
      console.log(JSON.stringify(out, null, 2));
    } else {
      const removedCount = out.hosts.reduce((sum, h) => sum + h.removed.length, 0);
      console.log(`Removed ${removedCount} Trueground integration(s) (scope=${out.scope}).`);
      for (const h of out.hosts) {
        for (const r of h.removed) console.log(`  - ${h.host} ${r.kind}: ${r.file}`);
      }
    }
    return;
  }

  if (command === "config") {
    const targetScope = flags.scope || null;
    const targetState = resolveStateDir(flags, targetScope);
    const action = subcommand || "show";
    if (action === "show") {
      const cfg = loadConfig(targetState);
      if (flags.json) console.log(JSON.stringify({ state_dir: targetState, config: cfg }, null, 2));
      else console.log(JSON.stringify(cfg, null, 2));
      return;
    }
    if (action === "get") {
      const key = positionals[0];
      if (!key) throw new TruegroundError("INVALID_INPUT", "Usage: trueground config get <dotted.key>", 2);
      const val = getConfigPath(loadConfig(targetState), key);
      if (flags.json) console.log(JSON.stringify({ key, value: val }, null, 2));
      else console.log(typeof val === "object" ? JSON.stringify(val, null, 2) : String(val ?? ""));
      return;
    }
    if (action === "set") {
      const [key, val] = positionals;
      if (!key || val === undefined) throw new TruegroundError("INVALID_INPUT", "Usage: trueground config set <dotted.key> <value>", 2);
      const next = setConfigKey(targetState, key, val);
      const panelActiveNote =
        (key === "reviewer.provider" || key === "reviewer.model") && Array.isArray(next.overseers) && next.overseers.length > 0
          ? "Note: an active multi-vendor panel (overseers) takes precedence over single reviewer settings. Run 'trueground config set overseers []' to return to single-reviewer mode."
          : null;
      if (flags.json) {
        console.log(JSON.stringify({ state_dir: targetState, key, value: getConfigPath(next, key), ...(panelActiveNote ? { warning: panelActiveNote } : {}) }, null, 2));
      } else {
        console.log(`Set ${key} = ${JSON.stringify(getConfigPath(next, key))} in ${path.join(targetState, "config.json")}`);
        if (panelActiveNote) console.log(panelActiveNote);
      }
      return;
    }
    if (action === "reset") {
      const next = resetConfig(targetState);
      if (flags.json) console.log(JSON.stringify({ state_dir: targetState, config: next }, null, 2));
      else console.log(`Reset config at ${path.join(targetState, "config.json")} to defaults.`);
      return;
    }
    throw new TruegroundError("UNKNOWN_SUBCOMMAND", `Unknown config action "${action}". Use show, get, set, or reset.`, 2);
  }

  const stateDir = resolveStateDir(flags, flags.scope || null);
  const cfg = loadConfig(stateDir);
  let cliWorkspace = null;
  if (flags.workspace !== undefined && flags.workspace !== null && String(flags.workspace).trim()) {
    const cand = path.resolve(String(flags.workspace).trim());
    if (!fs.existsSync(cand) || !fs.statSync(cand).isDirectory()) {
      throw new TruegroundError("INVALID_WORKSPACE", `Workspace directory does not exist: "${flags.workspace}".`, 2);
    }
    cliWorkspace = cand;
  } else {
    const preferCwd = cfg.setup?.scope === "global" || !cfg.default_workspace;
    if (preferCwd) {
      const resolvedCwd = path.resolve(process.cwd());
      const homeLower = path.resolve(os.homedir()).toLowerCase();
      const rootLower = path.parse(resolvedCwd).root.toLowerCase();
      if (resolvedCwd.toLowerCase() !== homeLower && resolvedCwd.toLowerCase() !== rootLower && fs.existsSync(resolvedCwd)) {
        cliWorkspace = findWorkspaceRoot(resolvedCwd).root;
      }
    }
    if (!cliWorkspace && cfg.default_workspace) {
      cliWorkspace = cfg.default_workspace;
    }
  }
  const configuredDefaultProject = cfg.default_project && cfg.default_project !== "default" ? cfg.default_project : null;
  const projectId =
    flags.project ||
    configuredDefaultProject ||
    (cliWorkspace ? deriveProjectIdFromCwd(findWorkspaceRoot(cliWorkspace).root) : "default");

  if (command === "mcp") {
    startMcpServer({ stateDir, evidenceDir: flags["evidence-dir"] || cfg.evidence_dir || null });
    return;
  }

  if (command === "ui") {
    const port = Number.parseInt(flags.port || String(cfg.ui?.port || 4318), 10);
    const { url } = await startUiServer({ stateDir, port });
    console.log(`Trueground Owner Console listening at ${url} (state=${stateDir})`);
    return;
  }

  let output;
  let human = null;
  let exitCode = 0;

  if (command === "init") {
    const next = saveConfig(stateDir, (cur) => ({
      ...cur,
      default_project: flags.project || cur.default_project || "default",
      default_workspace: flags.workspace ? path.resolve(flags.workspace) : cur.default_workspace,
      evidence_dir: flags["evidence-dir"] ? path.resolve(flags["evidence-dir"]) : cur.evidence_dir,
      reviewer: {
        ...cur.reviewer,
        provider: flags.reviewer || cur.reviewer.provider,
        model: flags.model !== undefined ? flags.model : cur.reviewer.model,
        reasoning_effort: flags.effort !== undefined ? flags.effort : cur.reviewer.reasoning_effort,
        web: flags["no-web"] ? false : (flags.web ? true : cur.reviewer.web)
      },
      verifier: {
        ...cur.verifier,
        provider: flags["no-verifier"] ? "none" : (flags.verifier || cur.verifier.provider),
        model: flags["verifier-model"] !== undefined ? flags["verifier-model"] : cur.verifier.model,
        enabled: flags["no-verifier"] ? false : cur.verifier.enabled
      },
      ui: {
        ...cur.ui,
        toast_notifications: flags["no-toast"] ? false : cur.ui.toast_notifications
      }
    }));
    if (flags.project || flags.workspace) {
      mutateProject(stateDir, next.default_project, (doc) => {
        if (flags.workspace) doc.workspace = path.resolve(flags.workspace);
      });
    }
    output = next;
    human = `Initialized Trueground at ${stateDir} (project=${next.default_project}, reviewer=${next.reviewer.provider}:${next.reviewer.model || "default"}, verifier=${next.verifier.enabled ? `${next.verifier.provider}:${next.verifier.model || "default"}` : "disabled"})`;
  } else if (command === "doctor") {
    const providers = detectProviders(cfg);
    const projects = listProjects(stateDir);
    const revReady = Boolean(providers[cfg.reviewer.provider]?.available);
    const panelReady = !Array.isArray(cfg.overseers) || cfg.overseers.length === 0
      ? true
      : cfg.overseers.every((o) => Boolean(providers[o.provider]?.available));
    const verReady = !cfg.verifier.enabled || cfg.verifier.provider === "none" || Boolean(providers[cfg.verifier.provider]?.available);
    const resolvedDocTriage = resolveTriageTarget(cfg, { models: readCachedModelCatalog(stateDir)?.providers || null });
    const triageReady = !resolvedDocTriage.enabled || resolvedDocTriage.provider === "none" || Boolean(providers[resolvedDocTriage.provider]?.available);
    let smoke = null;
    if (flags.smoke) {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "trueground-smoke-"));
      try {
        const r = runReview({
          stateDir: tmp,
          projectId: "smoke",
          goal: "Verify Trueground core review loop.",
          proposal: "Ready to run checks.",
          phase: "deciding",
          reviewerProvider: "fake",
          verifierProvider: "fake"
        });
        smoke = { ok: r.route === "closed_silent" && r.calls === 2, route: r.route, calls: r.calls };
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }
    output = {
      ok: revReady && panelReady && verReady && triageReady && (!smoke || smoke.ok),
      node: process.version,
      platform: process.platform,
      state_dir: stateDir,
      reviewer_ready: revReady,
      overseers_ready: panelReady,
      verifier_ready: verReady,
      triage_ready: triageReady,
      triage_resolved: resolvedDocTriage,
      config: cfg,
      projects_count: projects.length,
      providers,
      ...(smoke ? { smoke } : {})
    };
    human = [
      `Trueground doctor | Node ${process.version} | ok=${output.ok}`,
      `State: ${stateDir} (${projects.length} project(s))`,
      `Reviewer: ${cfg.reviewer.provider}${cfg.reviewer.model ? `:${cfg.reviewer.model}` : ""} (${revReady ? "ready" : "missing"})`,
      ...(Array.isArray(cfg.overseers) && cfg.overseers.length > 0
        ? [`Overseer panel (${cfg.overseer_strategy || "all"}): ${cfg.overseers.map((o) => `${o.provider}${o.model ? `:${o.model}` : ""} (${providers[o.provider]?.available ? "ready" : "missing"})`).join(", ")}`]
        : []),
      `Verifier: ${cfg.verifier.enabled && cfg.verifier.provider !== "none" ? `${cfg.verifier.provider}${cfg.verifier.model ? `:${cfg.verifier.model}` : ""} (${verReady ? "ready" : "missing"})` : "disabled"}`,
      `Pass 0 triage: ${resolvedDocTriage.enabled ? `${resolvedDocTriage.provider}${resolvedDocTriage.model ? `:${resolvedDocTriage.model}` : ""} (${resolvedDocTriage.source}, ${triageReady ? "ready" : "missing"})` : "disabled"}`,
      `Providers: ${Object.entries(providers).map(([k, v]) => `${k}=${v.available ? (v.version || "ok") : "missing"}`).join(" | ")}`
    ].concat(smoke ? [`Smoke check (built-in fake provider): ${smoke.ok ? "passed" : "failed"} (${smoke.route})`] : []).join("\n");
    if (!output.ok) exitCode = 1;
  } else if (command === "review") {
    const cliOverseers = [...(flags.overseer || []), ...(flags.overseers || [])];
    if (flags.reviewer === "fake" || flags.verifier === "fake" || parseOverseerList(cliOverseers).some((o) => o.provider === "fake")) {
      throw new TruegroundError("INVALID_PROVIDER", 'Provider "fake" is reserved for internal doctor smoke checks.', 2);
    }
    const receipt = runReview({
      stateDir,
      projectId,
      goal: flags.goal,
      proposal: flags.proposal,
      workItem: flags["work-item"] || "",
      phase: flags.phase || "deciding",
      constraints: flags.constraint || [],
      workspace: cliWorkspace,
      web: flags["no-web"] ? false : (flags.web ? true : null),
      skipBlind: Boolean(flags["skip-blind"]),
      skipVerifier: Boolean(flags["skip-verifier"] || flags["no-verifier"]),
      reviewerProvider: flags.reviewer || null,
      reviewerModel: flags.model !== undefined ? flags.model : null,
      reviewerEffort: flags.effort !== undefined ? flags.effort : null,
      overseers: cliOverseers.length > 0 ? cliOverseers : null,
      overseerStrategy: flags.strategy || null,
      verifierProvider: flags.verifier || null,
      verifierModel: flags["verifier-model"] !== undefined ? flags["verifier-model"] : null,
      verifierEffort: flags["verifier-effort"] !== undefined ? flags["verifier-effort"] : null,
      evidenceDir: flags["evidence-dir"] ? path.resolve(flags["evidence-dir"]) : null,
      notify: flags["no-toast"] ? false : null
    });
    output = receipt;
    human = formatReviewHuman(receipt);
    if (flags["require-clear"] && receipt.clearance_eligible !== true) exitCode = 4;
  } else if (command === "intent") {
    const { result } = mutateProject(stateDir, projectId, (doc) =>
      recordOwnerIntentEvent(doc, {
        operation: flags.op || flags.operation || "establish",
        purpose: flags.purpose,
        purposeKind: flags.kind || flags["purpose-kind"] || "custom",
        ownerQuote: flags.quote,
        scope: flags.scope || "project",
        priority: flags.priority || "unspecified",
        priorEventId: flags["prior-event"] || null,
        endCondition: flags["end-condition"] || null,
        exemptCategories: flags.exempt || [],
        speaker: "owner"
      }),
      { workspace: cliWorkspace }
    );
    output = result;
    human = `Recorded owner intent ${result.event.operation} (${result.event.event_id}): ${result.event.purpose}. Withdrawn alerts: ${result.withdrawn_alerts.length}`;
  } else if (command === "ontology") {
    if (flags.add || flags.statement) {
      const ev = flags.locator && flags.quote
        ? [{ locator: flags.locator, quote: flags.quote, origin: flags.origin || "owner_statement", scope: flags.scope || "project" }]
        : [];
      const { result } = mutateProject(stateDir, projectId, (doc) =>
        upsertAxiom(doc, {
          id: flags.id || null,
          statement: flags.statement || flags.add,
          subject: flags.subject || "general",
          scope: flags.scope || "project",
          kind: flags.kind || "observed_fact",
          evidence: ev,
          verifiedBy: "owner"
        })
      );
      output = result;
      human = `Recorded axiom ${result.axiom.id}: ${result.axiom.statement}`;
    } else if (flags.retire) {
      const ev = flags.locator && flags.quote
        ? [{ locator: flags.locator, quote: flags.quote, origin: flags.origin || "owner_statement", scope: flags.scope || "project" }]
        : [];
      const { result } = mutateProject(stateDir, projectId, (doc) =>
        retireAxiom(doc, {
          id: flags.retire,
          reason: flags.reason || "Retired by owner.",
          replacementStatement: flags.replacement || null,
          evidence: ev,
          verifiedBy: "owner"
        })
      );
      output = result;
      human = `Retired axiom ${flags.retire}. Reopened decisions: ${result.affected_decisions.join(", ") || "none"}`;
    } else {
      const doc = loadProject(stateDir, projectId, { createIfMissing: true });
      output = doc.ontology;
      const activeAx = doc.ontology.axioms.filter((a) => a.status === "active").length;
      const obsAx = doc.ontology.axioms.filter((a) => a.status === "obsolete").length;
      human = `Ontology [${projectId}]: ${activeAx} active axioms, ${obsAx} obsolete premises, ${doc.ontology.hypotheses.length} hypotheses, ${doc.ontology.decisions.length} decisions`;
    }
  } else if (command === "hypothesis") {
    const ev = flags.locator && flags.quote
      ? [{ locator: flags.locator, quote: flags.quote, origin: flags.origin || "workspace_observed", scope: flags.scope || "project" }]
      : [];
    const { result } = mutateProject(stateDir, projectId, (doc) =>
      upsertHypothesis(doc, {
        id: flags.id || null,
        statement: flags.statement,
        subject: flags.subject,
        scope: flags.scope || "project",
        status: flags.status || "open",
        confirmIf: flags["confirm-if"] || "",
        falsifyIf: flags["falsify-if"] || "",
        testCriteria: flags["test-criteria"] || "",
        evidence: ev,
        by: "owner"
      })
    );
    output = result;
    human = `Hypothesis ${result.hypothesis.id} [${result.hypothesis.status}]: ${result.hypothesis.statement}`;
  } else if (command === "decide") {
    const watch = flags["watch-topic"] || flags["watch-subject"] || flags.match || flags.query
      ? {
          topic: flags["watch-topic"] || "",
          subject: flags["watch-subject"] || flags.title || "",
          queries: flags.query || [],
          match_terms: flags.match || [],
          scope_must_match: flags["scope-match"] || [],
          exclude_terms: flags.exclude || []
        }
      : null;
    const { result } = mutateProject(stateDir, projectId, (doc) => {
      if (flags.id && flags.status && !flags.title) {
        if (!DECISION_STATUSES.has(flags.status)) {
          throw new TruegroundError("INVALID_INPUT", `Invalid decision status "${flags.status}".`, 2);
        }
        const dec = doc.ontology.decisions.find((d) => d.id === flags.id);
        if (!dec) throw new TruegroundError("NOT_FOUND", `Decision "${flags.id}" not found.`, 2);
        const ts = nowIso();
        dec.status = flags.status;
        if (flags.status !== "draft") {
          dec.owner_approved = true;
          if (!dec.approved_at) dec.approved_at = ts;
        }
        dec.updated_at = ts;
        dec.history.push({ action: "owner_status_update", status: dec.status, at: ts });
        return dec;
      }
      return recordLivingDecision(doc, {
        id: flags.id || null,
        title: flags.title,
        goal: flags.goal,
        choice: flags.choice,
        alternatives: flags.alternative || [],
        premiseIds: flags.premise || [],
        supportRule: flags["support-rule"] || "all_required",
        wouldReconsiderIf: flags["reconsider-if"] || "",
        nextCheck: flags["next-check"] || "",
        watch,
        status: flags.status || "active",
        ownerApproved: true
      });
    });
    output = result;
    human = `Decision ${result.id} [${result.status}]: ${result.title} (premises: ${result.premise_ids.join(", ") || "none"})`;
  } else if (command === "watch") {
    const res = runDecisionWatches({
      stateDir,
      projectId,
      evidenceDir: flags["evidence-dir"] ? path.resolve(flags["evidence-dir"]) : null,
      live: Boolean(flags.live),
      reviewerProvider: flags.reviewer || null,
      reviewerModel: flags.model || null,
      notify: flags["no-toast"] ? false : null
    });
    output = res;
    human = `Watch [${projectId}]: checked ${res.checked} decision(s), ${res.triggered.length} triggered, ${res.candidates.length} candidate(s), ${res.quiet.length} quiet`;
  } else if (command === "resolve") {
    if (!flags.id) throw new TruegroundError("INVALID_INPUT", "--id is required.", 2);
    const nextStatus = flags.status || "resolved";
    if (!["resolved", "withdrawn", "open"].includes(nextStatus)) {
      throw new TruegroundError("INVALID_INPUT", `Invalid inbox status "${nextStatus}".`, 2);
    }
    const { result } = mutateProject(stateDir, projectId, (doc) => {
      const item = doc.inbox.find((i) => i.id === flags.id);
      if (!item) throw new TruegroundError("NOT_FOUND", `Inbox item "${flags.id}" not found.`, 2);
      item.status = nextStatus;
      item.closed_at = nextStatus === "open" ? null : nowIso();
      item.resolution_note = flags.note || "";
      return item;
    });
    output = result;
    human = `Inbox item ${result.id} marked ${result.status}.`;
  } else if (command === "inbox") {
    if (flags.project) {
      const doc = loadProject(stateDir, projectId, { createIfMissing: true });
      const open = doc.inbox.filter((i) => i.status === "open");
      output = { project_id: projectId, open };
      human = open.length === 0
        ? `Inbox [${projectId}]: clean (0 open).`
        : open.map((i) => `[${i.id}] (${i.kind}) ${i.title}: ${i.summary}`).join("\n");
    } else {
      const all = listProjects(stateDir);
      const items = [];
      for (const p of all) {
        const doc = loadProject(stateDir, p.project_id);
        for (const i of (doc?.inbox || []).filter((x) => x.status === "open")) {
          items.push({ project_id: p.project_id, ...i });
        }
      }
      output = { open: items };
      human = items.length === 0
        ? "Owner Inbox: clean (0 open across all projects)."
        : items.map((i) => `[${i.project_id}/${i.id}] (${i.kind}) ${i.title}: ${i.summary}`).join("\n");
    }
  } else if (command === "evidence") {
    const evDir = flags["evidence-dir"] ? path.resolve(flags["evidence-dir"]) : cfg.evidence_dir;
    const lim = Number.parseInt(flags.limit || "8", 10);
    if (cfg.landscape?.enabled === true) {
      const res = lookupLandscapeEvidence({ query: flags.q || flags.query?.[0] || "", config: cfg, evidenceDir: evDir, limit: lim });
      output = { domains: res.domains, matches: res.cards, sources_used: res.sources_used, elapsed_ms: res.elapsed_ms };
      human = `Evidence (${res.domains.length} domains, ${res.sources_used.join("+") || "none"}): ${res.cards.length} matches (${res.elapsed_ms}ms)`;
    } else {
      const res = searchLocalEvidence(evDir, flags.q || flags.query?.[0] || "", { limit: lim });
      output = res;
      human = `Evidence (${res.domains.length} domains): ${res.matches.length} matches`;
    }
  } else if (command === "status") {
    const doc = loadProject(stateDir, projectId);
    if (!doc) {
      const all = listProjects(stateDir);
      output = { project_id: projectId, exists: false, projects: all, state_dir: stateDir, config: cfg };
      human = all.length === 0
        ? `No projects recorded at ${stateDir}.`
        : all.map((p) => `${p.project_id} (rev ${p.revision}) | inbox:${p.open_inbox} | failed:${p.failed_checks} | reconsider:${p.reconsider_decisions}`).join("\n");
    } else {
      const ctx = buildCompactOntologyContext(doc);
      const sav = doc.savings_totals || null;
      const lEp = resolveLandscapeEndpoint({ apiUrl: cfg.landscape?.api_url, apiKeyEnv: cfg.landscape?.api_key_env });
      output = {
        project_id: doc.project_id,
        workspace: doc.workspace,
        revision: doc.revision,
        savings_totals: sav,
        landscape: { enabled: cfg.landscape?.enabled === true, api_url: lEp.apiUrl, ready: cfg.landscape?.enabled === true && lEp.ready },
        ...ctx
      };
      human = [
        `Project: ${doc.project_id} (rev ${doc.revision}, workspace=${doc.workspace || "none"})`,
        `Purposes: ${ctx.active_purposes.map((p) => p.purpose).join(", ") || "none"}`,
        `Axioms: ${ctx.active_axioms.length} active, ${ctx.obsolete_premises.length} obsolete | Hypotheses: ${ctx.hypotheses.length}`,
        `Decisions: ${ctx.living_decisions.length} (${ctx.living_decisions.filter((d) => d.status === "reconsider").length} reconsider)`,
        `Failed checks: ${ctx.outstanding_checks.filter((c) => c.status === "failed").length} | Open inbox: ${ctx.open_inbox.length}`,
        ...(sav && sav.landscape_cards_used > 0
          ? [`Token-savings meter: ${sav.landscape_cards_used} verified landscape cards | est. ~${sav.est_tokens_saved.toLocaleString()} tokens & ${sav.est_web_searches_avoided} web search(es) saved`]
          : [])
      ].join("\n");
    }
  } else if (command === "stats") {
    const scopeProj = flags.project
      ? String(flags.project)
      : flags.here
        ? projectId
        : null;
    const daysVal = flags.days !== undefined ? Number(flags.days) : null;
    if (daysVal !== null && (!Number.isFinite(daysVal) || daysVal <= 0)) {
      throw new TruegroundError("INVALID_INPUT", "--days must be a positive number.", 2);
    }
    const stats = computeStats(stateDir, { projectId: scopeProj, days: daysVal });
    output = stats;
    human = flags.share ? formatStatsShare(stats) : formatStatsCard(stats);
  } else {
    throw new TruegroundError("UNKNOWN_COMMAND", `Unknown command "${command}". Run "trueground help".`, 2);
  }

  if (flags.json) {
    console.log(JSON.stringify(output, null, 2));
  } else {
    console.log(human ?? JSON.stringify(output, null, 2));
  }
  if (exitCode !== 0) process.exit(exitCode);
}

main().catch((err) => {
  const code = err?.code || "ERROR";
  const msg = err?.message || String(err);
  if (process.argv.includes("--json")) {
    console.error(JSON.stringify({ error: code, message: msg }));
  } else {
    console.error(`Error [${code}]: ${msg}`);
  }
  process.exit(Number.isInteger(err?.exitCode) ? err.exitCode : 1);
});
