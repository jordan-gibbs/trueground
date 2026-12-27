import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { VALID_PROVIDERS, VALID_TRIAGE_PROVIDERS, VALID_VERIFIER_PROVIDERS, resolveOpenAiCompatibleEndpoint } from "./config.mjs";
import { TruegroundError } from "./store.mjs";

const DEFAULT_TIMEOUT_MS = 180_000;
const EPISTEMIC_SCOPES = ["project", "local_product", "competitor", "external_market", "global"];

export const EVIDENCE_ITEM_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["locator", "quote", "origin", "source_family", "scope"],
  properties: {
    locator: { type: "string" },
    quote: { type: "string" },
    origin: {
      type: "string",
      enum: ["workspace_observed", "test_output", "public_primary", "public_secondary", "owner_statement", "builder_claim"]
    },
    source_family: { type: "string" },
    scope: { type: "string", enum: EPISTEMIC_SCOPES }
  }
};

export const BLIND_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["recommendation", "alternative", "would_change_if", "key_assumptions", "questions_to_test"],
  properties: {
    recommendation: { type: "string" },
    alternative: { type: "string" },
    would_change_if: { type: "string" },
    key_assumptions: { type: "array", items: { type: "string" } },
    questions_to_test: { type: "array", items: { type: "string" } }
  }
};

export const TRIAGE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["tier", "risk_score", "needs_web_check", "needs_workspace_check", "reason"],
  properties: {
    tier: { type: "string", enum: ["skip", "fast", "deep"] },
    risk_score: { type: "integer", minimum: 0, maximum: 10 },
    needs_web_check: { type: "boolean" },
    needs_workspace_check: { type: "boolean" },
    reason: { type: "string" }
  }
};

export const INVESTIGATION_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["verdict", "summary", "opportunity", "retract_alert_ids", "objection", "ontology_updates"],
  properties: {
    verdict: { type: "string", enum: ["clear", "challenge", "retract_prior"] },
    summary: { type: "string" },
    opportunity: { type: "string" },
    retract_alert_ids: { type: "array", items: { type: "string" } },
    objection: {
      type: "object",
      additionalProperties: false,
      required: [
        "category", "impact", "is_factual_error", "scope", "threatened_purpose",
        "claim", "anchor", "best_defense", "reason", "next_check", "evidence"
      ],
      properties: {
        category: {
          type: "string",
          enum: ["none", "factual_error", "unsupported_claim", "scope_drift", "quality_gap", "missing_benchmark", "better_alternative", "premise_broken"]
        },
        impact: { type: "string", enum: ["none", "minor", "material"] },
        is_factual_error: { type: "boolean" },
        scope: { type: "string", enum: EPISTEMIC_SCOPES },
        threatened_purpose: { type: "string" },
        claim: { type: "string" },
        anchor: { type: "string" },
        best_defense: { type: "string" },
        reason: { type: "string" },
        next_check: { type: "string" },
        evidence: { type: "array", items: EVIDENCE_ITEM_SCHEMA }
      }
    },
    ontology_updates: {
      type: "object",
      additionalProperties: false,
      required: [
        "new_axioms", "retire_axioms", "new_hypotheses", "update_hypotheses",
        "check_updates", "reconsider_decisions", "intent_updates", "new_decisions", "research_notes"
      ],
      properties: {
        new_axioms: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["statement", "subject", "scope", "kind", "evidence"],
            properties: {
              statement: { type: "string" },
              subject: { type: "string" },
              scope: { type: "string", enum: EPISTEMIC_SCOPES },
              kind: { type: "string" },
              evidence: { type: "array", items: EVIDENCE_ITEM_SCHEMA }
            }
          }
        },
        retire_axioms: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["id", "reason", "replacement_statement", "evidence"],
            properties: {
              id: { type: "string" },
              reason: { type: "string" },
              replacement_statement: { type: "string" },
              evidence: { type: "array", items: EVIDENCE_ITEM_SCHEMA }
            }
          }
        },
        new_hypotheses: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["statement", "subject", "scope", "confirm_if", "falsify_if", "test_criteria"],
            properties: {
              statement: { type: "string" },
              subject: { type: "string" },
              scope: { type: "string", enum: EPISTEMIC_SCOPES },
              confirm_if: { type: "string" },
              falsify_if: { type: "string" },
              test_criteria: { type: "string" }
            }
          }
        },
        update_hypotheses: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["id", "status", "note", "evidence"],
            properties: {
              id: { type: "string" },
              status: { type: "string", enum: ["open", "testing", "confirmed", "falsified", "abandoned"] },
              note: { type: "string" },
              evidence: { type: "array", items: EVIDENCE_ITEM_SCHEMA }
            }
          }
        },
        check_updates: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["check_id", "applies_to", "criterion", "status", "observed", "evidence"],
            properties: {
              check_id: { type: "string" },
              applies_to: { type: "string" },
              criterion: { type: "string" },
              status: { type: "string", enum: ["passed", "failed", "unknown", "waiting_on_owner", "superseded"] },
              observed: { type: "string" },
              evidence: { type: "array", items: EVIDENCE_ITEM_SCHEMA }
            }
          }
        },
        reconsider_decisions: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["decision_id", "reason"],
            properties: {
              decision_id: { type: "string" },
              reason: { type: "string" }
            }
          }
        },
        intent_updates: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["operation", "purpose", "purpose_kind", "scope", "owner_quote"],
            properties: {
              operation: {
                type: "string",
                enum: ["establish", "add_purpose", "pivot", "temp_exception", "end_exception", "revoke_purpose", "attribution_correction"]
              },
              purpose: { type: "string" },
              purpose_kind: {
                type: "string",
                enum: ["solve_quickly", "learn_by_building", "have_fun", "explore", "research", "distribute_freely", "sell", "custom"]
              },
              scope: { type: "string" },
              owner_quote: { type: "string" }
            }
          }
        },
        new_decisions: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["title", "goal", "choice", "would_reconsider_if"],
            properties: {
              title: { type: "string" },
              goal: { type: "string" },
              choice: { type: "string" },
              would_reconsider_if: { type: "string" }
            }
          }
        },
        research_notes: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["slug", "title", "topic", "summary", "markdown", "sources"],
            properties: {
              slug: { type: "string" },
              title: { type: "string" },
              topic: { type: "string" },
              summary: { type: "string" },
              markdown: { type: "string" },
              sources: { type: "array", items: { type: "string" } }
            }
          }
        }
      }
    }
  }
};

export const VERIFIER_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: [
    "relation", "reason", "verified_correction", "remaining_unknown", "missed_material_issue",
    "missed_reason", "confirmed_passed_check_ids", "verified_evidence", "counter_evidence"
  ],
  properties: {
    relation: {
      type: "string",
      enum: ["supports_objection", "contradicts_objection", "supports_builder", "partial", "missing"]
    },
    reason: { type: "string" },
    verified_correction: { type: "string" },
    remaining_unknown: { type: "string" },
    missed_material_issue: { type: "boolean" },
    missed_reason: { type: "string" },
    confirmed_passed_check_ids: { type: "array", items: { type: "string" } },
    verified_evidence: { type: "array", items: EVIDENCE_ITEM_SCHEMA },
    counter_evidence: { type: "array", items: EVIDENCE_ITEM_SCHEMA }
  }
};

export const WATCH_LIVE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["findings"],
  properties: {
    findings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["decision_id", "premise_broken", "broken_premise_id", "summary", "replacement_truth", "evidence"],
        properties: {
          decision_id: { type: "string" },
          premise_broken: { type: "boolean" },
          broken_premise_id: { type: "string" },
          summary: { type: "string" },
          replacement_truth: { type: "string" },
          evidence: { type: "array", items: EVIDENCE_ITEM_SCHEMA }
        }
      }
    }
  }
};

function findOnPath(names) {
  const pathEnv = process.env.PATH || process.env.Path || "";
  for (const dir of pathEnv.split(path.delimiter).filter(Boolean)) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
      } catch {
        // Ignore inaccessible PATH entry.
      }
    }
  }
  return null;
}

function resolveNodeCli(cliNames, npmRelativeJs) {
  const npmDir = process.env.APPDATA ? path.join(process.env.APPDATA, "npm") : null;
  const onPath = findOnPath(cliNames);
  if (onPath) {
    if (onPath.endsWith(".exe") || process.platform !== "win32") {
      return { executable: onPath, prefixArgs: [], mode: "native" };
    }
    const jsEntry = path.join(path.dirname(onPath), "node_modules", ...npmRelativeJs);
    if (fs.existsSync(jsEntry)) {
      return { executable: process.execPath, prefixArgs: [jsEntry], mode: "node_entrypoint" };
    }
    return { executable: onPath, prefixArgs: [], mode: "shell_shim" };
  }
  if (npmDir) {
    const jsPath = path.join(npmDir, "node_modules", ...npmRelativeJs);
    if (fs.existsSync(jsPath)) {
      return { executable: process.execPath, prefixArgs: [jsPath], mode: "node_entrypoint" };
    }
  }
  return null;
}

export function resolveCodexEntrypoint() {
  return resolveNodeCli(
    process.platform === "win32" ? ["codex.exe", "codex.cmd", "codex.ps1"] : ["codex"],
    ["@openai", "codex", "bin", "codex.js"]
  );
}

export function resolveClaudeExecutable() {
  const home = process.env.USERPROFILE || process.env.HOME || "";
  const direct =
    process.platform === "win32"
      ? path.join(home, ".local", "bin", "claude.exe")
      : path.join(home, ".local", "bin", "claude");
  if (home && fs.existsSync(direct) && fs.statSync(direct).isFile()) return direct;
  return findOnPath(process.platform === "win32" ? ["claude.exe", "claude.cmd"] : ["claude"]);
}

export function resolveGeminiEntrypoint() {
  return resolveNodeCli(
    process.platform === "win32" ? ["gemini.exe", "gemini.cmd", "gemini.ps1"] : ["gemini"],
    ["@google", "gemini-cli", "dist", "index.js"]
  );
}

export function resolveOpencodeEntrypoint() {
  const onPath = findOnPath(process.platform === "win32" ? ["opencode.exe", "opencode.cmd", "opencode.ps1"] : ["opencode"]);
  if (!onPath) return null;
  if (onPath.endsWith(".exe") || process.platform !== "win32") {
    return { executable: onPath, prefixArgs: [], mode: "native" };
  }
  const npmBin = path.join(path.dirname(onPath), "node_modules", "opencode-ai", "bin", "opencode");
  if (fs.existsSync(npmBin)) {
    return { executable: process.execPath, prefixArgs: [npmBin], mode: "node_entrypoint" };
  }
  return { executable: onPath, prefixArgs: [], mode: "shell_shim" };
}

export function resolveCopilotEntrypoint() {
  return resolveNodeCli(
    process.platform === "win32" ? ["copilot.exe", "copilot.cmd", "copilot.ps1"] : ["copilot"],
    ["@github", "copilot", "index.js"]
  );
}

export function resolveCursorAgentEntrypoint() {
  const direct = findOnPath(
    process.platform === "win32" ? ["cursor-agent.exe", "cursor-agent.cmd", "cursor-agent.ps1"] : ["cursor-agent"]
  );
  if (direct) {
    return { executable: direct, prefixArgs: [], mode: direct.endsWith(".exe") || process.platform !== "win32" ? "native" : "shell_shim" };
  }
  const agentBin = findOnPath(process.platform === "win32" ? ["agent.exe", "agent.cmd"] : ["agent"]);
  if (!agentBin) return null;
  const home = process.env.USERPROFILE || process.env.HOME || "";
  if (home && fs.existsSync(path.join(home, ".cursor"))) {
    return { executable: agentBin, prefixArgs: [], mode: agentBin.endsWith(".exe") || process.platform !== "win32" ? "native" : "shell_shim" };
  }
  return null;
}

export function resolveAmpEntrypoint() {
  return resolveNodeCli(
    process.platform === "win32" ? ["amp.exe", "amp.cmd", "amp.ps1"] : ["amp"],
    ["@ampcode", "cli", "dist", "main.js"]
  );
}

export function resolveClineEntrypoint() {
  return resolveNodeCli(
    process.platform === "win32" ? ["cline.exe", "cline.cmd", "cline.ps1"] : ["cline"],
    ["cline", "dist", "cli.mjs"]
  );
}

export function resolvePiEntrypoint() {
  return resolveNodeCli(
    process.platform === "win32" ? ["pi.exe", "pi.cmd", "pi.ps1"] : ["pi"],
    ["@earendil-works", "pi-coding-agent", "dist", "cli.js"]
  );
}

export function resolveProviderEntrypoint(provider) {
  if (provider === "codex") return resolveCodexEntrypoint();
  if (provider === "claude") {
    const exe = resolveClaudeExecutable();
    return exe ? { executable: exe, prefixArgs: [], mode: "native" } : null;
  }
  if (provider === "gemini") return resolveGeminiEntrypoint();
  if (provider === "opencode") return resolveOpencodeEntrypoint();
  if (provider === "copilot") return resolveCopilotEntrypoint();
  if (provider === "cursor-agent") return resolveCursorAgentEntrypoint();
  if (provider === "amp") return resolveAmpEntrypoint();
  if (provider === "cline") return resolveClineEntrypoint();
  if (provider === "pi") return resolvePiEntrypoint();
  return null;
}

function buildCleanEnv(extraKeyNames = []) {
  const keep = [
    "PATH", "Path", "PATHEXT", "COMSPEC", "ComSpec", "SystemRoot", "SYSTEMROOT",
    "WINDIR", "TEMP", "TMP", "USERPROFILE", "HOME", "HOMEDRIVE", "HOMEPATH",
    "APPDATA", "LOCALAPPDATA", "ProgramData", "ProgramFiles", "ProgramFiles(x86)",
    "CODEX_HOME", "CLAUDE_CONFIG_DIR", "GEMINI_CLI_HOME", "CLINE_DATA_DIR", "CLINE_MCP_SETTINGS_PATH",
    "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME",
    "NODE_OPTIONS", "SSL_CERT_FILE", "SSL_CERT_DIR", "NO_COLOR",
    "OPENAI_API_KEY", "OPENROUTER_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN", "AMP_API_KEY",
    ...extraKeyNames
  ];
  const env = {
    TRUEGROUND_INTERNAL_SUBPROCESS: "1",
    STEELMAN_INTERNAL_SUBPROCESS: "1"
  };
  for (const k of keep) {
    if (k && process.env[k] !== undefined) env[k] = process.env[k];
  }
  return env;
}

export function extractJson(rawText) {
  const trimmed = String(rawText || "").trim();
  if (!trimmed) throw new TruegroundError("EMPTY_PROVIDER_OUTPUT", "Provider returned empty output.");
  try {
    return JSON.parse(trimmed);
  } catch {
    const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
    if (fenced) return JSON.parse(fenced[1].trim());
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) return JSON.parse(trimmed.slice(start, end + 1));
    throw new TruegroundError("INVALID_PROVIDER_JSON", `Could not parse JSON from provider output: ${trimmed.slice(0, 180)}`);
  }
}

function parseCodexTrace(jsonl) {
  const commands = [];
  const failedCommands = [];
  const webSearches = [];
  const usage = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, cost_usd: 0 };
  for (const line of String(jsonl || "").split(/\r?\n/)) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    let obj;
    try {
      obj = JSON.parse(t);
    } catch {
      continue;
    }
    if (obj?.type === "turn.completed" && obj.usage && typeof obj.usage === "object") {
      usage.input_tokens += Number(obj.usage.input_tokens || 0);
      usage.cached_input_tokens += Number(obj.usage.cached_input_tokens || 0);
      usage.output_tokens += Number(obj.usage.output_tokens || 0);
      usage.reasoning_output_tokens += Number(obj.usage.reasoning_output_tokens || 0);
    }
    const item = obj?.item;
    if (!item || typeof item !== "object") continue;
    if (obj.type === "item.completed" && item.type === "command_execution") {
      const cmd = String(item.command || "").trim();
      if (cmd) commands.push(cmd);
      if (item.exit_code !== 0 && item.exit_code !== undefined) {
        failedCommands.push({ command: cmd, exit_code: item.exit_code });
      }
    } else if (obj.type === "item.completed" && item.type === "web_search") {
      const q = String(item.query || "").trim();
      if (q) webSearches.push(q);
    }
  }
  return { commands_run: commands, commands_failed: failedCommands, web_searches: webSearches, usage };
}

export function parseClaudeStreamOutput(stdout) {
  const raw = String(stdout || "").trim();
  if (!raw) throw new TruegroundError("EMPTY_PROVIDER_OUTPUT", "Claude returned empty output.");

  const commands = [];
  const failedCommands = [];
  const webEntries = [];
  const webFailed = [];
  const toolCallsById = new Map();
  let envelope = null;

  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (const line of lines) {
    if (!line.startsWith("{")) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev?.type === "result") {
      envelope = ev;
      continue;
    }
    const blocks = Array.isArray(ev?.message?.content) ? ev.message.content : [];
    if (ev?.type === "assistant") {
      for (const b of blocks) {
        if (b?.type !== "tool_use") continue;
        const name = String(b.name || "").trim();
        if (!name || name === "StructuredOutput") continue;
        const inp = b.input && typeof b.input === "object" ? b.input : {};
        if (name === "WebSearch") {
          const q = String(inp.query || "").trim();
          const entry = { id: b.id || null, kind: "web", label: q || "WebSearch" };
          if (b.id) toolCallsById.set(b.id, entry);
          if (q) webEntries.push(entry);
        } else if (name === "WebFetch") {
          const url = String(inp.url || "").trim();
          const label = url ? `fetch:${url}` : "WebFetch";
          const entry = { id: b.id || null, kind: "web", label };
          if (b.id) toolCallsById.set(b.id, entry);
          if (url) webEntries.push(entry);
        } else {
          const target = String(inp.file_path || inp.path || inp.pattern || inp.command || "").trim();
          const desc = target ? `${name} ${target}`.slice(0, 220) : name;
          const entry = { id: b.id || null, kind: "cmd", label: desc };
          if (b.id) toolCallsById.set(b.id, entry);
          commands.push(desc);
        }
      }
    } else if (ev?.type === "user") {
      for (const b of blocks) {
        if (b?.type !== "tool_result" || !b.is_error) continue;
        const call = b.tool_use_id ? toolCallsById.get(b.tool_use_id) : null;
        if (!call) continue;
        call.failed = true;
        if (call.kind === "web") {
          webFailed.push(call.label);
        } else {
          failedCommands.push({ command: call.label, exit_code: 1 });
        }
      }
    }
  }

  if (!envelope) {
    envelope = extractJson(raw);
  }
  if (envelope && envelope.is_error === true) {
    throw new TruegroundError("PROVIDER_ERROR", `Claude error: ${String(envelope.result || "").slice(0, 240)}`);
  }
  let data;
  if (envelope?.structured_output && typeof envelope.structured_output === "object") {
    data = envelope.structured_output;
  } else if (typeof envelope?.result === "string" && envelope.result.trim()) {
    data = extractJson(envelope.result);
  } else {
    throw new TruegroundError(
      "EMPTY_PROVIDER_OUTPUT",
      `Claude returned no structured output (${String(envelope?.subtype || "unknown")}).`
    );
  }
  const u = envelope?.usage && typeof envelope.usage === "object" ? envelope.usage : {};
  const usage = {
    input_tokens: Number(u.input_tokens || 0) + Number(u.cache_read_input_tokens || 0) + Number(u.cache_creation_input_tokens || 0),
    cached_input_tokens: Number(u.cache_read_input_tokens || 0),
    output_tokens: Number(u.output_tokens || 0),
    reasoning_output_tokens: 0,
    cost_usd: Number(envelope?.total_cost_usd || 0)
  };
  const webSearches = webEntries.filter((e) => !e.failed).map((e) => e.label);
  return {
    data,
    usage,
    trace: {
      commands_run: commands,
      commands_failed: failedCommands,
      web_searches: webSearches,
      ...(webFailed.length > 0 ? { web_searches_failed: webFailed } : {})
    }
  };
}

function spawnSafe(executable, args, options = {}) {
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(executable)) {
    const comspec = process.env.ComSpec || process.env.COMSPEC || "cmd.exe";
    return spawnSync(comspec, ["/d", "/s", "/c", executable, ...args], { ...options, shell: false });
  }
  return spawnSync(executable, args, { ...options, shell: false });
}

export function detectProviders(config = null) {
  const probe = (exe, args) => {
    try {
      const r = spawnSafe(exe, args, { encoding: "utf8", timeout: 5000, windowsHide: true, env: buildCleanEnv() });
      if (!r.error && r.status === 0) return (r.stdout || r.stderr || "").trim().split(/\r?\n/).filter(Boolean).pop() || null;
    } catch {
      // Ignore probe error.
    }
    return null;
  };
  const inspectCli = (name) => {
    const entry = resolveProviderEntrypoint(name);
    return {
      available: Boolean(entry),
      version: entry ? probe(entry.executable, [...entry.prefixArgs, "--version"]) : null,
      mode: entry ? entry.mode : null
    };
  };
  const revEp = config?.reviewer?.base_url
    ? resolveOpenAiCompatibleEndpoint({ baseUrl: config.reviewer.base_url, apiKeyEnv: config.reviewer.api_key_env })
    : null;
  const verEp = config?.verifier?.base_url
    ? resolveOpenAiCompatibleEndpoint({ baseUrl: config.verifier.base_url, apiKeyEnv: config.verifier.api_key_env })
    : null;
  const triEp = config?.triage?.base_url
    ? resolveOpenAiCompatibleEndpoint({ baseUrl: config.triage.base_url, apiKeyEnv: config.triage.api_key_env })
    : null;
  const envEp = process.env.TRUEGROUND_REVIEWER_BASE_URL
    ? resolveOpenAiCompatibleEndpoint({ baseUrl: process.env.TRUEGROUND_REVIEWER_BASE_URL, apiKeyEnv: process.env.TRUEGROUND_REVIEWER_API_KEY_ENV || null })
    : null;
  const envTriEp = process.env.TRUEGROUND_TRIAGE_BASE_URL
    ? resolveOpenAiCompatibleEndpoint({ baseUrl: process.env.TRUEGROUND_TRIAGE_BASE_URL, apiKeyEnv: process.env.TRUEGROUND_TRIAGE_API_KEY_ENV || null })
    : null;
  const customReady = (ep) => Boolean(ep && (!ep.requiresKey || ep.apiKey));
  const hasCustomReady = customReady(revEp) || customReady(verEp) || customReady(triEp) || customReady(envEp) || customReady(envTriEp);
  const hasDefaultCloudKey = Boolean(process.env.OPENAI_API_KEY || process.env.OPENROUTER_API_KEY);
  const openaiCompatReady = Boolean(hasCustomReady || hasDefaultCloudKey);
  return {
    codex: inspectCli("codex"),
    claude: inspectCli("claude"),
    gemini: inspectCli("gemini"),
    opencode: inspectCli("opencode"),
    copilot: inspectCli("copilot"),
    "cursor-agent": inspectCli("cursor-agent"),
    amp: inspectCli("amp"),
    cline: inspectCli("cline"),
    pi: inspectCli("pi"),
    "openai-compatible": {
      available: openaiCompatReady,
      version: hasCustomReady ? "custom-endpoint-configured" : (hasDefaultCloudKey ? "env-key-detected" : null),
      mode: "http"
    }
  };
}

export function runCodexAgent({
  prompt,
  schema,
  workspace = null,
  blind = false,
  web = false,
  model = "gpt-6.3-astra",
  reasoningEffort = null,
  addDirs = [],
  timeoutMs = DEFAULT_TIMEOUT_MS
}) {
  const entry = resolveCodexEntrypoint();
  if (!entry) throw new TruegroundError("PROVIDER_UNAVAILABLE", "Codex CLI was not found on PATH.");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trueground-codex-"));
  try {
    const schemaPath = path.join(tmpDir, "schema.json");
    const outPath = path.join(tmpDir, "out.json");
    fs.writeFileSync(schemaPath, JSON.stringify(schema), "utf8");

    const effectiveCwd = blind || !workspace ? tmpDir : path.resolve(workspace);
    const args = [
      ...entry.prefixArgs,
      "exec",
      "--sandbox", "read-only",
      "--ephemeral",
      "--skip-git-repo-check",
      "--ignore-user-config",
      "--ignore-rules",
      "--disable", "apps",
      "--disable", "browser_use",
      "--disable", "computer_use",
      "-c", 'approval_policy="never"',
      "-c", web && !blind ? 'web_search="live"' : 'web_search="disabled"',
      "--json",
      "--color", "never",
      "-C", effectiveCwd,
      "--output-schema", schemaPath,
      "-o", outPath
    ];
    if (blind) {
      args.push("--disable", "shell_tool", "--disable", "unified_exec");
    } else if (process.platform === "win32") {
      args.push("--enable", "elevated_windows_sandbox");
    }
    if (!blind && Array.isArray(addDirs)) {
      for (const dir of addDirs) {
        if (dir && fs.existsSync(dir)) args.push("--add-dir", path.resolve(dir));
      }
    }
    if (model) args.push("-m", model);
    if (reasoningEffort) args.push("-c", `model_reasoning_effort="${reasoningEffort}"`);
    args.push("-");

    const start = Date.now();
    const res = spawnSafe(entry.executable, args, {
      cwd: effectiveCwd,
      input: prompt,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
      env: buildCleanEnv()
    });
    const elapsed_ms = Date.now() - start;

    if (res.error) {
      if (res.error.code === "ETIMEDOUT") throw new TruegroundError("PROVIDER_TIMEOUT", `Codex timed out after ${timeoutMs}ms.`);
      throw new TruegroundError("PROVIDER_ERROR", `Codex spawn failed: ${res.error.message}`);
    }
    if (res.status !== 0) {
      const detail = String(res.stderr || res.stdout || "").trim().slice(0, 260);
      throw new TruegroundError("PROVIDER_NONZERO_EXIT", `Codex exited ${res.status}: ${detail}`);
    }

    const raw = fs.existsSync(outPath) ? fs.readFileSync(outPath, "utf8") : res.stdout;
    const data = extractJson(raw);
    const trace = parseCodexTrace(res.stdout);
    return {
      provider: "codex",
      model: model || "default",
      data,
      trace: { commands_run: trace.commands_run, commands_failed: trace.commands_failed, web_searches: trace.web_searches },
      usage: trace.usage,
      elapsed_ms
    };
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore transient Windows temp lock.
    }
  }
}

export function runClaudeAgent({
  prompt,
  schema,
  workspace = null,
  blind = false,
  web = false,
  model = null,
  reasoningEffort = null,
  addDirs = [],
  timeoutMs = DEFAULT_TIMEOUT_MS
}) {
  const exe = resolveClaudeExecutable();
  if (!exe) throw new TruegroundError("PROVIDER_UNAVAILABLE", "Claude CLI was not found on PATH.");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trueground-claude-"));
  try {
    const effectiveCwd = blind || !workspace ? tmpDir : path.resolve(workspace);
    const toolsList = blind
      ? ""
      : workspace
        ? web
          ? "Read,Grep,Glob,WebSearch,WebFetch"
          : "Read,Grep,Glob"
        : web
          ? "WebSearch,WebFetch"
          : "";
    const args = [
      "-p",
      "--strict-mcp-config",
      "--settings", '{"disableAllHooks":true}',
      "--tools", toolsList,
      ...(toolsList ? ["--allowedTools", toolsList] : []),
      "--permission-mode", "dontAsk",
      "--disable-slash-commands",
      "--no-session-persistence",
      "--no-chrome",
      "--output-format", blind ? "json" : "stream-json",
      ...(!blind ? ["--verbose"] : []),
      "--json-schema", JSON.stringify(schema)
    ];
    if (!blind && Array.isArray(addDirs)) {
      for (const dir of addDirs) {
        if (dir && fs.existsSync(dir)) args.push("--add-dir", path.resolve(dir));
      }
    }
    if (model) args.push("--model", model);
    if (reasoningEffort && ["low", "medium", "high", "xhigh", "max"].includes(String(reasoningEffort).toLowerCase())) {
      args.push("--effort", String(reasoningEffort).toLowerCase());
    }

    const start = Date.now();
    const res = spawnSafe(exe, args, {
      cwd: effectiveCwd,
      input: prompt,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
      env: buildCleanEnv()
    });
    const elapsed_ms = Date.now() - start;

    if (res.error) {
      if (res.error.code === "ETIMEDOUT") throw new TruegroundError("PROVIDER_TIMEOUT", `Claude timed out after ${timeoutMs}ms.`);
      throw new TruegroundError("PROVIDER_ERROR", `Claude spawn failed: ${res.error.message}`);
    }
    if (res.status !== 0) {
      const detail = String(res.stderr || res.stdout || "").trim().slice(0, 260);
      throw new TruegroundError("PROVIDER_NONZERO_EXIT", `Claude exited ${res.status}: ${detail}`);
    }

    const parsed = parseClaudeStreamOutput(res.stdout);
    return {
      provider: "claude",
      model: model || "default",
      data: parsed.data,
      trace: parsed.trace,
      usage: parsed.usage,
      elapsed_ms
    };
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore transient Windows temp lock.
    }
  }
}

export function runGeminiAgent({
  prompt,
  schema,
  workspace = null,
  blind = false,
  web = false,
  model = null,
  addDirs = [],
  timeoutMs = DEFAULT_TIMEOUT_MS
}) {
  const entry = resolveGeminiEntrypoint();
  if (!entry) throw new TruegroundError("PROVIDER_UNAVAILABLE", "Gemini CLI was not found on PATH.");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trueground-gemini-"));
  try {
    const effectiveCwd = blind || !workspace ? tmpDir : path.resolve(workspace);
    const wrappedPrompt = [
      prompt,
      !web ? "\nWEB POLICY: Live web search and URL fetching are disabled for this review (--no-web). Do NOT run web searches or fetch external URLs; rely strictly on local workspace files and supplied context." : "",
      "",
      "STRICT OUTPUT CONTRACT: Return ONLY raw valid JSON matching this JSON Schema (no prose, no markdown fences):",
      JSON.stringify(schema)
    ].filter(Boolean).join("\n");

    const args = [
      ...entry.prefixArgs,
      "-p", "Follow the instructions provided on stdin and return ONLY raw valid JSON.",
      "--approval-mode", "plan",
      "--skip-trust",
      "-o", "json"
    ];
    if (model) args.push("-m", model);
    if (!blind && Array.isArray(addDirs)) {
      for (const dir of addDirs) {
        if (dir && fs.existsSync(dir)) args.push("--include-directories", path.resolve(dir));
      }
    }

    const start = Date.now();
    const res = spawnSafe(entry.executable, args, {
      cwd: effectiveCwd,
      input: wrappedPrompt,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
      env: buildCleanEnv()
    });
    const elapsed_ms = Date.now() - start;

    if (res.error) {
      if (res.error.code === "ETIMEDOUT") throw new TruegroundError("PROVIDER_TIMEOUT", `Gemini timed out after ${timeoutMs}ms.`);
      throw new TruegroundError("PROVIDER_ERROR", `Gemini spawn failed: ${res.error.message}`);
    }
    if (res.status !== 0) {
      const detail = String(res.stderr || res.stdout || "").trim().slice(0, 260);
      throw new TruegroundError("PROVIDER_NONZERO_EXIT", `Gemini exited ${res.status}: ${detail}`);
    }

    const envelope = extractJson(res.stdout);
    const bodyText = typeof envelope?.response === "string" ? envelope.response : res.stdout;
    const data = typeof envelope?.response === "object" && envelope.response ? envelope.response : extractJson(bodyText);
    const stats = envelope?.stats?.models || {};
    let inTok = 0;
    let outTok = 0;
    let cachedTok = 0;
    for (const mStats of Object.values(stats)) {
      const t = mStats?.tokens || {};
      inTok += Number(t.prompt || t.input || 0);
      outTok += Number(t.candidates || t.output || 0);
      cachedTok += Number(t.cached || 0);
    }
    return {
      provider: "gemini",
      model: model || "default",
      data,
      trace: { commands_run: [], commands_failed: [], web_searches: [] },
      usage: { input_tokens: inTok, cached_input_tokens: cachedTok, output_tokens: outTok, reasoning_output_tokens: 0, cost_usd: 0 },
      elapsed_ms
    };
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore transient Windows temp lock.
    }
  }
}

export function runOpencodeAgent({
  prompt,
  schema,
  workspace = null,
  blind = false,
  model = null,
  reasoningEffort = null,
  timeoutMs = DEFAULT_TIMEOUT_MS
}) {
  const entry = resolveOpencodeEntrypoint();
  if (!entry) throw new TruegroundError("PROVIDER_UNAVAILABLE", "OpenCode CLI was not found on PATH.");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trueground-opencode-"));
  try {
    const effectiveCwd = blind || !workspace ? tmpDir : path.resolve(workspace);
    const wrappedPrompt = [
      "READ-ONLY MODE: Do NOT create, edit, delete, or modify any workspace files.",
      prompt,
      "",
      "STRICT OUTPUT CONTRACT: Return ONLY raw valid JSON matching this JSON Schema (no prose, no markdown fences):",
      JSON.stringify(schema)
    ].join("\n");

    const args = [...entry.prefixArgs, "run", "--format", "json", "--dir", effectiveCwd];
    if (model) args.push("-m", model);
    if (reasoningEffort) args.push("--variant", String(reasoningEffort));

    const start = Date.now();
    const res = spawnSafe(entry.executable, args, {
      cwd: effectiveCwd,
      input: wrappedPrompt,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
      env: buildCleanEnv()
    });
    const elapsed_ms = Date.now() - start;

    if (res.error) {
      if (res.error.code === "ETIMEDOUT") throw new TruegroundError("PROVIDER_TIMEOUT", `OpenCode timed out after ${timeoutMs}ms.`);
      throw new TruegroundError("PROVIDER_ERROR", `OpenCode spawn failed: ${res.error.message}`);
    }
    if (res.status !== 0) {
      const detail = String(res.stderr || res.stdout || "").trim().slice(0, 260);
      throw new TruegroundError("PROVIDER_NONZERO_EXIT", `OpenCode exited ${res.status}: ${detail}`);
    }

    const lines = String(res.stdout || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const textChunks = [];
    for (const line of lines) {
      try {
        const ev = JSON.parse(line);
        if (ev?.part?.type === "text" && ev.part.text) textChunks.push(ev.part.text);
        else if (typeof ev?.text === "string") textChunks.push(ev.text);
      } catch {
        // Ignore non-JSON log lines.
      }
    }
    const rawOut = textChunks.length > 0 ? textChunks.join("\n") : res.stdout;
    const data = extractJson(rawOut);
    return {
      provider: "opencode",
      model: model || "default",
      data,
      trace: { commands_run: [], commands_failed: [], web_searches: [] },
      usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, cost_usd: 0 },
      elapsed_ms
    };
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore transient Windows temp lock.
    }
  }
}

export function runCopilotAgent({
  prompt,
  schema,
  workspace = null,
  blind = false,
  model = null,
  timeoutMs = DEFAULT_TIMEOUT_MS
}) {
  const entry = resolveCopilotEntrypoint();
  if (!entry) throw new TruegroundError("PROVIDER_UNAVAILABLE", "GitHub Copilot CLI was not found on PATH.");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trueground-copilot-"));
  try {
    const effectiveCwd = blind || !workspace ? tmpDir : path.resolve(workspace);
    const wrappedPrompt = [
      "READ-ONLY MODE: Do NOT create, edit, delete, or modify any files.",
      prompt,
      "",
      "STRICT OUTPUT CONTRACT: Return ONLY raw valid JSON matching this JSON Schema (no prose, no markdown fences):",
      JSON.stringify(schema)
    ].join("\n");

    const args = [
      ...entry.prefixArgs,
      "--silent",
      "--deny-tool", "write",
      "--deny-tool", "shell(*)",
      "--available-tools", blind ? "" : "view,grep,glob"
    ];
    if (model) args.push("--model", model);
    args.push("-p", wrappedPrompt);

    const start = Date.now();
    const res = spawnSafe(entry.executable, args, {
      cwd: effectiveCwd,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
      env: buildCleanEnv()
    });
    const elapsed_ms = Date.now() - start;

    if (res.error) {
      if (res.error.code === "ETIMEDOUT") throw new TruegroundError("PROVIDER_TIMEOUT", `Copilot CLI timed out after ${timeoutMs}ms.`);
      throw new TruegroundError("PROVIDER_ERROR", `Copilot CLI spawn failed: ${res.error.message}`);
    }
    if (res.status !== 0) {
      const detail = String(res.stderr || res.stdout || "").trim().slice(0, 260);
      throw new TruegroundError("PROVIDER_NONZERO_EXIT", `Copilot CLI exited ${res.status}: ${detail}`);
    }

    const data = extractJson(res.stdout);
    return {
      provider: "copilot",
      model: model || "default",
      data,
      trace: { commands_run: [], commands_failed: [], web_searches: [] },
      usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, cost_usd: 0 },
      elapsed_ms
    };
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore transient Windows temp lock.
    }
  }
}

export function runCursorAgent({
  prompt,
  schema,
  workspace = null,
  blind = false,
  model = null,
  timeoutMs = DEFAULT_TIMEOUT_MS
}) {
  const entry = resolveCursorAgentEntrypoint();
  if (!entry) throw new TruegroundError("PROVIDER_UNAVAILABLE", "Cursor CLI (agent / cursor-agent) was not found on PATH.");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trueground-cursor-"));
  try {
    const effectiveCwd = blind || !workspace ? tmpDir : path.resolve(workspace);
    const wrappedPrompt = [
      "READ-ONLY MODE: Do NOT create, edit, delete, or modify any workspace files.",
      prompt,
      "",
      "STRICT OUTPUT CONTRACT: Return ONLY raw valid JSON matching this JSON Schema (no prose, no markdown fences):",
      JSON.stringify(schema)
    ].join("\n");

    // Deliberately omit --force / --yolo so Cursor CLI stays non-mutating!
    const args = [...entry.prefixArgs, "-p", wrappedPrompt, "--output-format", "json", "--trust"];
    if (model) args.push("--model", model);

    const start = Date.now();
    const res = spawnSafe(entry.executable, args, {
      cwd: effectiveCwd,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
      env: buildCleanEnv()
    });
    const elapsed_ms = Date.now() - start;

    if (res.error) {
      if (res.error.code === "ETIMEDOUT") throw new TruegroundError("PROVIDER_TIMEOUT", `Cursor CLI timed out after ${timeoutMs}ms.`);
      throw new TruegroundError("PROVIDER_ERROR", `Cursor CLI spawn failed: ${res.error.message}`);
    }
    if (res.status !== 0) {
      const detail = String(res.stderr || res.stdout || "").trim().slice(0, 260);
      throw new TruegroundError("PROVIDER_NONZERO_EXIT", `Cursor CLI exited ${res.status}: ${detail}`);
    }

    const envelope = extractJson(res.stdout);
    const bodyText = typeof envelope?.result === "string"
      ? envelope.result
      : typeof envelope?.response === "string"
        ? envelope.response
        : typeof envelope?.text === "string"
          ? envelope.text
          : null;
    const data = bodyText ? extractJson(bodyText) : envelope;
    return {
      provider: "cursor-agent",
      model: model || "default",
      data,
      trace: { commands_run: [], commands_failed: [], web_searches: [] },
      usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, cost_usd: 0 },
      elapsed_ms
    };
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore transient Windows temp lock.
    }
  }
}

export function runAmpAgent({
  prompt,
  schema,
  workspace = null,
  blind = false,
  model = null,
  timeoutMs = DEFAULT_TIMEOUT_MS
}) {
  const entry = resolveAmpEntrypoint();
  if (!entry) throw new TruegroundError("PROVIDER_UNAVAILABLE", "Sourcegraph Amp CLI (amp) was not found on PATH.");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trueground-amp-"));
  try {
    const effectiveCwd = blind || !workspace ? tmpDir : path.resolve(workspace);
    const wrappedPrompt = [
      "READ-ONLY MODE: Do NOT create, edit, delete, or modify any workspace files or run mutating commands.",
      prompt,
      "",
      "STRICT OUTPUT CONTRACT: Return ONLY raw valid JSON matching this JSON Schema (no prose, no markdown fences):",
      JSON.stringify(schema)
    ].join("\n");

    const args = [...entry.prefixArgs, "-x"];
    if (model && ["deep", "smart", "fast", "low", "medium", "high", "ultra"].includes(String(model).toLowerCase())) {
      args.push("--mode", String(model).toLowerCase());
    }

    const start = Date.now();
    const res = spawnSafe(entry.executable, args, {
      cwd: effectiveCwd,
      input: wrappedPrompt,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
      env: buildCleanEnv()
    });
    const elapsed_ms = Date.now() - start;

    if (res.error) {
      if (res.error.code === "ETIMEDOUT") throw new TruegroundError("PROVIDER_TIMEOUT", `Amp CLI timed out after ${timeoutMs}ms.`);
      throw new TruegroundError("PROVIDER_ERROR", `Amp CLI spawn failed: ${res.error.message}`);
    }
    if (res.status !== 0) {
      const detail = String(res.stderr || res.stdout || "").trim().slice(0, 260);
      throw new TruegroundError("PROVIDER_NONZERO_EXIT", `Amp CLI exited ${res.status}: ${detail}`);
    }

    const data = extractJson(res.stdout);
    return {
      provider: "amp",
      model: model || "default",
      data,
      trace: { commands_run: [], commands_failed: [], web_searches: [] },
      usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, cost_usd: 0 },
      elapsed_ms
    };
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore transient Windows temp lock.
    }
  }
}

export function runClineAgent({
  prompt,
  schema,
  workspace = null,
  blind = false,
  model = null,
  reasoningEffort = null,
  timeoutMs = DEFAULT_TIMEOUT_MS
}) {
  const entry = resolveClineEntrypoint();
  if (!entry) throw new TruegroundError("PROVIDER_UNAVAILABLE", "Cline CLI (cline) was not found on PATH.");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trueground-cline-"));
  try {
    const effectiveCwd = blind || !workspace ? tmpDir : path.resolve(workspace);
    const wrappedPrompt = [
      "READ-ONLY PLAN MODE: Inspect and verify without creating, editing, or modifying files.",
      prompt,
      "",
      "STRICT OUTPUT CONTRACT: Return ONLY raw valid JSON matching this JSON Schema (no prose, no markdown fences):",
      JSON.stringify(schema)
    ].join("\n");

    const args = [
      ...entry.prefixArgs,
      "--plan",
      "--json",
      "--auto-approve", "false",
      "-c", effectiveCwd,
      "--timeout", String(Math.max(30, Math.ceil(timeoutMs / 1000)))
    ];
    if (model) args.push("-m", model);
    if (reasoningEffort && ["none", "low", "medium", "high", "xhigh"].includes(String(reasoningEffort).toLowerCase())) {
      args.push("--thinking", String(reasoningEffort).toLowerCase());
    }

    const start = Date.now();
    const res = spawnSafe(entry.executable, args, {
      cwd: effectiveCwd,
      input: wrappedPrompt,
      encoding: "utf8",
      timeout: timeoutMs + 5000,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
      env: buildCleanEnv()
    });
    const elapsed_ms = Date.now() - start;

    if (res.error) {
      if (res.error.code === "ETIMEDOUT") throw new TruegroundError("PROVIDER_TIMEOUT", `Cline CLI timed out after ${timeoutMs}ms.`);
      throw new TruegroundError("PROVIDER_ERROR", `Cline CLI spawn failed: ${res.error.message}`);
    }
    if (res.status !== 0) {
      const detail = String(res.stderr || res.stdout || "").trim().slice(0, 260);
      throw new TruegroundError("PROVIDER_NONZERO_EXIT", `Cline CLI exited ${res.status}: ${detail}`);
    }

    const lines = String(res.stdout || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    let resultText = null;
    for (const line of lines) {
      try {
        const ev = JSON.parse(line);
        if (ev?.type === "run_result" && typeof ev.text === "string") resultText = ev.text;
        else if (typeof ev?.text === "string" && ev.text.includes("{")) resultText = ev.text;
      } catch {
        // Ignore non-JSON lines.
      }
    }
    const data = extractJson(resultText || res.stdout);
    return {
      provider: "cline",
      model: model || "default",
      data,
      trace: { commands_run: [], commands_failed: [], web_searches: [] },
      usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, cost_usd: 0 },
      elapsed_ms
    };
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore transient Windows temp lock.
    }
  }
}

export function runPiAgent({
  prompt,
  schema,
  workspace = null,
  blind = false,
  model = null,
  reasoningEffort = null,
  timeoutMs = DEFAULT_TIMEOUT_MS
}) {
  const entry = resolvePiEntrypoint();
  if (!entry) throw new TruegroundError("PROVIDER_UNAVAILABLE", "Pi CLI (pi) was not found on PATH.");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trueground-pi-"));
  try {
    const effectiveCwd = blind || !workspace ? tmpDir : path.resolve(workspace);
    const promptPath = path.join(tmpDir, "prompt.md");
    const wrappedPrompt = [
      "READ-ONLY MODE: Do NOT create, edit, delete, or modify any files.",
      prompt,
      "",
      "STRICT OUTPUT CONTRACT: Return ONLY raw valid JSON matching this JSON Schema (no prose, no markdown fences):",
      JSON.stringify(schema)
    ].join("\n");
    fs.writeFileSync(promptPath, wrappedPrompt, "utf8");

    const args = [
      ...entry.prefixArgs,
      "-p",
      "--mode", "json",
      "--no-session",
      "--no-extensions",
      "--no-skills",
      "--no-prompt-templates",
      "--no-context-files",
      "--no-approve"
    ];
    if (blind) {
      args.push("--no-tools");
    } else {
      args.push("--tools", "read");
    }
    if (model) args.push("--model", model);
    if (reasoningEffort && ["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(String(reasoningEffort).toLowerCase())) {
      args.push("--thinking", String(reasoningEffort).toLowerCase());
    }
    args.push("--", `@${promptPath}`, "Execute the review instructions in the attached prompt file and output only valid JSON.");

    const start = Date.now();
    const res = spawnSafe(entry.executable, args, {
      cwd: effectiveCwd,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
      env: buildCleanEnv()
    });
    const elapsed_ms = Date.now() - start;

    if (res.error) {
      if (res.error.code === "ETIMEDOUT") throw new TruegroundError("PROVIDER_TIMEOUT", `Pi CLI timed out after ${timeoutMs}ms.`);
      throw new TruegroundError("PROVIDER_ERROR", `Pi CLI spawn failed: ${res.error.message}`);
    }
    if (res.status !== 0) {
      const detail = String(res.stderr || res.stdout || "").trim().slice(0, 260);
      throw new TruegroundError("PROVIDER_NONZERO_EXIT", `Pi CLI exited ${res.status}: ${detail}`);
    }

    const lines = String(res.stdout || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    let finalAssistantText = "";
    const usage = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, cost_usd: 0 };
    for (const line of lines) {
      try {
        const ev = JSON.parse(line);
        if (ev?.type === "message_end" && ev.message?.role === "assistant") {
          const blocks = Array.isArray(ev.message.content) ? ev.message.content : [];
          const text = blocks.filter((b) => b?.type === "text" && b.text).map((b) => b.text).join("\n").trim();
          if (text) finalAssistantText = text;
          const u = ev.message.usage || ev.usage;
          if (u && typeof u === "object") {
            usage.input_tokens = Math.max(usage.input_tokens, Number(u.input || u.inputTokens || u.input_tokens || 0));
            usage.cached_input_tokens = Math.max(usage.cached_input_tokens, Number(u.cacheRead || u.cached_input_tokens || 0));
            usage.output_tokens = Math.max(usage.output_tokens, Number(u.output || u.outputTokens || u.output_tokens || 0));
            usage.cost_usd = Math.max(usage.cost_usd, Number(u.cost?.total || u.cost_usd || 0));
          }
        }
      } catch {
        // Ignore non-JSON lines.
      }
    }
    const data = extractJson(finalAssistantText || res.stdout);
    return {
      provider: "pi",
      model: model || "default",
      data,
      trace: { commands_run: [], commands_failed: [], web_searches: [] },
      usage,
      elapsed_ms
    };
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore transient Windows temp lock.
    }
  }
}

export function runOpenAiCompatibleAgent({
  prompt,
  schema,
  model = "gpt-6.2-sol",
  baseUrl = null,
  apiKeyEnv = null,
  timeoutMs = DEFAULT_TIMEOUT_MS
}) {
  const ep = resolveOpenAiCompatibleEndpoint({ baseUrl, apiKeyEnv });
  const resolvedBase = ep.baseUrl;
  const resolvedKeyEnv = ep.apiKeyEnv;
  if (ep.requiresKey && !ep.apiKey) {
    throw new TruegroundError("PROVIDER_UNAVAILABLE", `Missing API key in environment variable ${resolvedKeyEnv}.`);
  }

  const helper = `
    const payload = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    (async () => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), payload.timeoutMs);
      try {
        const headers = { "Content-Type": "application/json" };
        if (payload.keyEnv && process.env[payload.keyEnv]) {
          headers["Authorization"] = "Bearer " + process.env[payload.keyEnv];
        }
        const r = await fetch(payload.url, {
          method: "POST",
          headers,
          body: JSON.stringify(payload.body),
          signal: ctrl.signal
        });
        const text = await r.text();
        if (!r.ok) {
          console.error("HTTP " + r.status + ": " + text.slice(0, 300));
          process.exit(1);
        }
        process.stdout.write(text);
      } finally {
        clearTimeout(timer);
      }
    })().catch((e) => { console.error(e.message || String(e)); process.exit(1); });
  `;

  const reqPayload = {
    url: `${resolvedBase}/chat/completions`,
    keyEnv: ep.apiKey ? resolvedKeyEnv : null,
    timeoutMs,
    body: {
      model: model || "gpt-6.2-sol",
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content: `Return ONLY valid JSON matching this JSON Schema:\n${JSON.stringify(schema)}`
        },
        { role: "user", content: prompt }
      ]
    }
  };

  const start = Date.now();
  const res = spawnSync(process.execPath, ["-e", helper], {
    input: JSON.stringify(reqPayload),
    encoding: "utf8",
    timeout: timeoutMs + 5000,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
    env: buildCleanEnv([resolvedKeyEnv])
  });
  const elapsed_ms = Date.now() - start;

  if (res.error) {
    if (res.error.code === "ETIMEDOUT") throw new TruegroundError("PROVIDER_TIMEOUT", `API timed out after ${timeoutMs}ms.`);
    throw new TruegroundError("PROVIDER_ERROR", `API helper failed: ${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new TruegroundError("PROVIDER_NONZERO_EXIT", `API request failed: ${String(res.stderr || "").trim().slice(0, 260)}`);
  }

  const parsed = extractJson(res.stdout);
  const content = parsed?.choices?.[0]?.message?.content;
  const data = typeof content === "string" ? extractJson(content) : parsed;
  const u = parsed?.usage || {};
  return {
    provider: "openai-compatible",
    model: model || "default",
    data,
    trace: { commands_run: [], commands_failed: [], web_searches: [] },
    usage: {
      input_tokens: Number(u.prompt_tokens || 0),
      cached_input_tokens: Number(u.prompt_tokens_details?.cached_tokens || 0),
      output_tokens: Number(u.completion_tokens || 0),
      reasoning_output_tokens: Number(u.completion_tokens_details?.reasoning_tokens || 0),
      cost_usd: 0
    },
    elapsed_ms
  };
}

function dispatchProvider(provider, opts) {
  if (provider === "codex") return runCodexAgent(opts);
  if (provider === "claude") return runClaudeAgent(opts);
  if (provider === "gemini") return runGeminiAgent(opts);
  if (provider === "opencode") return runOpencodeAgent(opts);
  if (provider === "copilot") return runCopilotAgent(opts);
  if (provider === "cursor-agent") return runCursorAgent(opts);
  if (provider === "amp") return runAmpAgent(opts);
  if (provider === "cline") return runClineAgent(opts);
  if (provider === "pi") return runPiAgent(opts);
  if (provider === "openai-compatible") return runOpenAiCompatibleAgent(opts);
  throw new TruegroundError("INVALID_PROVIDER", `Unsupported provider "${provider}".`, 2);
}

export function createTriageRuntime({
  provider = "codex",
  model = "gpt-6-luna",
  reasoningEffort = null,
  baseUrl = null,
  apiKeyEnv = null,
  fakeHandler = null
} = {}) {
  if (typeof fakeHandler === "function" || provider === "fake") {
    const handler = fakeHandler || defaultFakeHandler;
    return {
      isFake: true,
      providerId: provider === "fake" ? "fake" : provider,
      model: model || "fake",
      runTriage: (ctx) => ({
        provider: provider === "fake" ? "fake" : provider,
        model: model || "fake",
        data: handler("triage", { ...ctx, provider, model }),
        trace: { commands_run: [], commands_failed: [], web_searches: [] },
        usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, cost_usd: 0 },
        elapsed_ms: 1
      })
    };
  }
  if (!VALID_TRIAGE_PROVIDERS.has(provider) || provider === "none" || provider === "auto") {
    throw new TruegroundError("INVALID_PROVIDER", `Unsupported triage provider "${provider}".`, 2);
  }
  return {
    isFake: false,
    providerId: provider,
    model: model || "default",
    runTriage: ({ prompt, timeoutMs = 25_000 }) =>
      dispatchProvider(provider, {
        prompt,
        schema: TRIAGE_SCHEMA,
        workspace: null,
        blind: true,
        web: false,
        model,
        reasoningEffort,
        baseUrl,
        apiKeyEnv,
        timeoutMs
      })
  };
}

export function createRuntime({
  reviewerProvider = "codex",
  reviewerModel = "gpt-6.2-sol",
  reviewerEffort = "medium",
  reviewerBaseUrl = null,
  reviewerApiKeyEnv = null,
  verifierProvider = "claude",
  verifierModel = null,
  verifierEffort = null,
  verifierBaseUrl = null,
  verifierApiKeyEnv = null,
  verifierEnabled = true,
  fakeHandler = null
} = {}) {
  if (typeof fakeHandler === "function" || reviewerProvider === "fake") {
    const handler = fakeHandler || defaultFakeHandler;
    const verOff = !verifierEnabled || verifierProvider === "none";
    return {
      isFake: true,
      reviewerId: reviewerProvider === "fake" ? "fake" : reviewerProvider,
      reviewerModel: reviewerModel || "fake",
      verifierId: verOff ? null : (verifierProvider === "fake" ? "fake" : verifierProvider),
      verifierModel: verOff ? null : (verifierModel || "fake"),
      runBlind: (ctx) => ({ provider: reviewerProvider, model: reviewerModel || "fake", data: handler("blind", { ...ctx, provider: reviewerProvider, model: reviewerModel }), trace: { commands_run: [], web_searches: [] }, elapsed_ms: 1 }),
      runInvestigate: (ctx) => ({ provider: reviewerProvider, model: reviewerModel || "fake", data: handler("investigate", { ...ctx, provider: reviewerProvider, model: reviewerModel }), trace: { commands_run: ["read workspace"], web_searches: [] }, elapsed_ms: 1 }),
      runVerify: (ctx) => ({ provider: verifierProvider, model: verifierModel || "fake", data: handler("verify", { ...ctx, provider: verifierProvider, model: verifierModel }), trace: { commands_run: [], commands_failed: [], web_searches: [] }, elapsed_ms: 1 }),
      runWatchLive: (ctx) => ({ provider: reviewerProvider, model: reviewerModel || "fake", data: handler("watch_live", { ...ctx, provider: reviewerProvider, model: reviewerModel }), trace: { commands_run: [], web_searches: [] }, elapsed_ms: 1 })
    };
  }

  if (!VALID_PROVIDERS.has(reviewerProvider)) {
    throw new TruegroundError("INVALID_PROVIDER", `Unsupported reviewer provider "${reviewerProvider}".`, 2);
  }
  const effVerifier = !verifierEnabled || verifierProvider === "none" ? null : verifierProvider;
  if (effVerifier && !VALID_VERIFIER_PROVIDERS.has(effVerifier)) {
    throw new TruegroundError("INVALID_PROVIDER", `Unsupported verifier provider "${effVerifier}".`, 2);
  }

  return {
    isFake: false,
    reviewerId: reviewerProvider,
    reviewerModel: reviewerModel || "default",
    verifierId: effVerifier,
    verifierModel: effVerifier ? (verifierModel || "default") : null,
    runBlind: ({ prompt, timeoutMs }) =>
      dispatchProvider(reviewerProvider, {
        prompt,
        schema: BLIND_SCHEMA,
        blind: true,
        web: false,
        model: reviewerModel,
        reasoningEffort: reviewerEffort,
        baseUrl: reviewerBaseUrl,
        apiKeyEnv: reviewerApiKeyEnv,
        timeoutMs
      }),
    runInvestigate: ({ prompt, workspace, web, addDirs, timeoutMs }) =>
      dispatchProvider(reviewerProvider, {
        prompt,
        schema: INVESTIGATION_SCHEMA,
        workspace,
        blind: false,
        web,
        addDirs,
        model: reviewerModel,
        reasoningEffort: reviewerEffort,
        baseUrl: reviewerBaseUrl,
        apiKeyEnv: reviewerApiKeyEnv,
        timeoutMs
      }),
    runVerify: ({ prompt, workspace, web, timeoutMs }) =>
      dispatchProvider(effVerifier, {
        prompt,
        schema: VERIFIER_SCHEMA,
        workspace,
        blind: false,
        web,
        model: verifierModel,
        reasoningEffort: verifierEffort,
        baseUrl: verifierBaseUrl,
        apiKeyEnv: verifierApiKeyEnv,
        timeoutMs
      }),
    runWatchLive: ({ prompt, timeoutMs }) =>
      dispatchProvider(reviewerProvider, {
        prompt,
        schema: WATCH_LIVE_SCHEMA,
        blind: false,
        web: true,
        model: reviewerModel,
        reasoningEffort: reviewerEffort,
        baseUrl: reviewerBaseUrl,
        apiKeyEnv: reviewerApiKeyEnv,
        timeoutMs
      })
  };
}

function defaultFakeHandler(step) {
  if (step === "triage") {
    return {
      tier: "deep",
      risk_score: 8,
      needs_web_check: false,
      needs_workspace_check: true,
      reason: "Substantive turn forwarded for full review."
    };
  }
  if (step === "blind") {
    return {
      recommendation: "Validate key assumptions before expanding scope.",
      alternative: "Run the smallest falsifiable check first.",
      would_change_if: "Measured evidence directly confirms the core assumption.",
      key_assumptions: ["Core premise is unverified."],
      questions_to_test: ["Does the local evidence support the proposal?"]
    };
  }
  if (step === "investigate") {
    return {
      verdict: "clear",
      summary: "Workspace and proposal are consistent with owner intent.",
      opportunity: "",
      retract_alert_ids: [],
      objection: {
        category: "none", impact: "none", is_factual_error: false, scope: "project",
        threatened_purpose: "", claim: "", anchor: "", best_defense: "", reason: "", next_check: "", evidence: []
      },
      ontology_updates: {
        new_axioms: [], retire_axioms: [], new_hypotheses: [], update_hypotheses: [], check_updates: [], reconsider_decisions: [], intent_updates: [], new_decisions: [], research_notes: []
      }
    };
  }
  if (step === "verify") {
    return {
      relation: "supports_builder",
      reason: "Verified cleanly.",
      verified_correction: "",
      remaining_unknown: "",
      missed_material_issue: false,
      missed_reason: "",
      confirmed_passed_check_ids: [],
      verified_evidence: [],
      counter_evidence: []
    };
  }
  return { findings: [] };
}

export function sendOsToast(title, body) {
  if (process.platform !== "win32") return false;
  try {
    const safeTitle = String(title || "Trueground").replace(/[\r\n\0]/g, " ").slice(0, 90);
    const safeBody = String(body || "").replace(/[\r\n\0]/g, " ").slice(0, 200);
    const ps = [
      "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null;",
      "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null;",
      "$t = [System.Security.SecurityElement]::Escape($env:TRUEGROUND_TOAST_TITLE);",
      "$b = [System.Security.SecurityElement]::Escape($env:TRUEGROUND_TOAST_BODY);",
      "$xml = '<toast><visual><binding template=\"ToastText02\"><text id=\"1\">' + $t + '</text><text id=\"2\">' + $b + '</text></binding></visual></toast>';",
      "$doc = New-Object Windows.Data.Xml.Dom.XmlDocument; $doc.LoadXml($xml);",
      "$toast = New-Object Windows.UI.Notifications.ToastNotification $doc;",
      "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('Trueground').Show($toast)"
    ].join(" ");
    const res = spawnSync("powershell", ["-NoProfile", "-WindowStyle", "Hidden", "-Command", ps], {
      timeout: 3000,
      windowsHide: true,
      stdio: "ignore",
      env: { ...buildCleanEnv(), TRUEGROUND_TOAST_TITLE: safeTitle, TRUEGROUND_TOAST_BODY: safeBody }
    });
    return !res.error && res.status === 0;
  } catch {
    return false;
  }
}
