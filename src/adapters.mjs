import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getQuickProviderModels, inferVendor, parseOverseerList, pickTriageModel } from "./catalog.mjs";
import { VALID_MODES, VALID_SCOPES, loadConfig, saveConfig } from "./config.mjs";
import { detectProviders } from "./runtime.mjs";
import {
  TruegroundError,
  defaultGlobalStateDir,
  findWorkspaceRoot,
  readRawJsonFile,
  writeJsonAtomic,
  writeTextAtomic
} from "./store.mjs";

export const SUPPORTED_HOSTS = [
  "claude",
  "codex",
  "gemini",
  "cursor",
  "antigravity",
  "opencode",
  "copilot",
  "amp",
  "cline",
  "pi"
];
export const HOOK_CAPABLE_HOSTS = new Set(["claude", "codex", "gemini", "cursor", "antigravity"]);

const PROMPT_START = "<!-- trueground:start -->";
const PROMPT_END = "<!-- trueground:end -->";
const TOML_START = "# trueground:start";
const TOML_END = "# trueground:end";

export function buildPromptBlock() {
  return [
    PROMPT_START,
    "## Trueground Oversight",
    "",
    "Trueground is connected via MCP (`trueground_review`, `trueground_status`, `trueground_ontology`, `trueground_hypothesis`, `trueground_decide`, `trueground_check_watches`, `trueground_evidence`).",
    "",
    "- Before committing to major architecture, pricing, model, or scientific claims, or before declaring multi-file work complete, call `trueground_review` with the owner's actual `goal` and your current `proposal`.",
    "- Keep `goal` free of your own draft proposal so Pass 1 stays unanchored and blind.",
    "- Skip `trueground_review` on trivial edits, formatting, or simple file reads.",
    "- Pre-register risky bets with `trueground_hypothesis` and record major architectural choices as drafts with `trueground_decide` (the owner approves decisions and intent pivots).",
    "- You can select a specific reviewer or verifier model per review (`reviewer_provider`, `reviewer_model`, `verifier_provider`, `verifier_model`) when configured policy allows it.",
    PROMPT_END
  ].join("\n");
}

export function buildPiPromptBlock() {
  return [
    PROMPT_START,
    "## Trueground Oversight",
    "",
    "Trueground is available via the `trueground` CLI for independent, read-only adversarial reviews outside this conversation.",
    "",
    "- Before committing to major architecture, pricing, model, or scientific claims, or before declaring multi-file work complete, run:",
    "  `trueground review --goal \"<owner goal without your draft>\" --proposal \"<your current plan or summary>\" --phase deciding --json`",
    "- Skip reviews on trivial edits, formatting, or simple file reads.",
    "- Run `trueground models` to see hydrated reviewer models available on this machine, and pass `--reviewer <provider> --model <id>` to switch models per review.",
    PROMPT_END
  ].join("\n");
}

function isEphemeralNpxPath(filePath) {
  return /[\\/]_npx[\\/]/i.test(String(filePath || ""));
}

function findGlobalTruegroundBin() {
  const pathEnv = process.env.PATH || process.env.Path || "";
  const names = process.platform === "win32" ? ["trueground.cmd", "trueground.exe"] : ["trueground"];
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

function formatShellArg(val) {
  const s = String(val || "");
  return /[\s"'`&|;()<>]/.test(s) ? `"${s}"` : s;
}

export function resolveInvocationSpec(cliPath) {
  const resolved = path.resolve(cliPath).replace(/\\/g, "/");
  if (!isEphemeralNpxPath(resolved)) {
    return {
      ephemeral: false,
      command: "node",
      prefixArgs: [resolved],
      hookPrefix: `node ${formatShellArg(resolved)}`
    };
  }
  const globalBin = findGlobalTruegroundBin();
  if (globalBin) {
    return {
      ephemeral: false,
      command: "trueground",
      prefixArgs: [],
      hookPrefix: "trueground"
    };
  }
  return {
    ephemeral: true,
    command: "npx",
    prefixArgs: ["-y", "trueground@latest"],
    hookPrefix: "npx -y trueground@latest"
  };
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function upsertMarkedBlock(filePath, startMarker, endMarker, blockText) {
  const existing = fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "") : "";
  const re = new RegExp(`${escapeRegExp(startMarker)}[\\s\\S]*?${escapeRegExp(endMarker)}`, "m");
  let next;
  if (re.test(existing)) {
    next = existing.replace(re, blockText);
  } else if (existing.trim().length > 0) {
    next = `${existing.replace(/\s*$/, "")}\n\n${blockText}\n`;
  } else {
    next = `${blockText}\n`;
  }
  writeTextAtomic(filePath, next);
  return { filePath, updated: next !== existing };
}

export function removeMarkedBlock(filePath, startMarker, endMarker) {
  if (!fs.existsSync(filePath)) return { filePath, removed: false };
  const existing = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
  const re = new RegExp(`\\n*${escapeRegExp(startMarker)}[\\s\\S]*?${escapeRegExp(endMarker)}\\n*`, "m");
  if (!re.test(existing)) return { filePath, removed: false };
  const cleaned = existing.replace(re, "\n\n").replace(/^\n+/, "").replace(/\n{3,}/g, "\n\n");
  if (!cleaned.trim()) {
    fs.rmSync(filePath, { force: true });
  } else {
    writeTextAtomic(filePath, `${cleaned.trimEnd()}\n`);
  }
  return { filePath, removed: true };
}

function isTruegroundHookCmd(h, cleanLegacy = false) {
  if (typeof h?.command !== "string") return false;
  if (/trueground[\\/]bin[\\/]trueground\.mjs["']?\s+hook\b/i.test(h.command)) return true;
  if (/\b(?:npx\s+-y\s+)?trueground(?:@[^\s]+)?\s+hook\s+(user-prompt|stop)\b/i.test(h.command)) return true;
  if (cleanLegacy && /steelman(?:-v3)?[\\/]bin[\\/]steelman\.mjs["']?\s+hook\b/i.test(h.command)) return true;
  return false;
}

function stripTruegroundFromHookList(list, cleanLegacy = false) {
  let removed = false;
  const out = [];
  for (const entry of Array.isArray(list) ? list : []) {
    if (!entry || !Array.isArray(entry.hooks)) {
      out.push(entry);
      continue;
    }
    const kept = entry.hooks.filter((h) => !isTruegroundHookCmd(h, cleanLegacy));
    if (kept.length !== entry.hooks.length) removed = true;
    if (kept.length > 0) out.push({ ...entry, hooks: kept });
  }
  return { list: out, removed };
}

function stripTruegroundFromFlatHookList(list, cleanLegacy = false) {
  let removed = false;
  const out = [];
  for (const entry of Array.isArray(list) ? list : []) {
    if (entry && typeof entry === "object" && isTruegroundHookCmd(entry, cleanLegacy)) {
      removed = true;
      continue;
    }
    out.push(entry);
  }
  return { list: out, removed };
}

function removeGroupedHooksFromJson(filePath, eventKeys, cleanLegacy = false) {
  if (!fs.existsSync(filePath)) return { filePath, removed: false };
  const doc = readRawJsonFile(filePath) || {};
  if (!doc.hooks || typeof doc.hooks !== "object") return { filePath, removed: false };
  let changed = false;
  for (const key of eventKeys) {
    if (!Array.isArray(doc.hooks[key])) continue;
    const res = stripTruegroundFromHookList(doc.hooks[key], cleanLegacy);
    if (res.removed) changed = true;
    if (res.list.length === 0) delete doc.hooks[key];
    else doc.hooks[key] = res.list;
  }
  if (changed) writeJsonAtomic(filePath, doc);
  return { filePath, removed: changed };
}

function removeCursorHooksFromJson(filePath, cleanLegacy = false) {
  if (!fs.existsSync(filePath)) return { filePath, removed: false };
  const doc = readRawJsonFile(filePath) || {};
  if (!doc.hooks || typeof doc.hooks !== "object") return { filePath, removed: false };
  let changed = false;
  for (const key of ["beforeSubmitPrompt", "stop"]) {
    if (!Array.isArray(doc.hooks[key])) continue;
    const res = stripTruegroundFromFlatHookList(doc.hooks[key], cleanLegacy);
    if (res.removed) changed = true;
    if (res.list.length === 0) delete doc.hooks[key];
    else doc.hooks[key] = res.list;
  }
  if (changed) writeJsonAtomic(filePath, doc);
  return { filePath, removed: changed };
}
function removeAntigravityHooksFromJson(filePath, cleanLegacy = false) {
  if (!fs.existsSync(filePath)) return { filePath, removed: false };
  const doc = readRawJsonFile(filePath) || {};
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return { filePath, removed: false };
  let changed = false;
  if ("trueground" in doc) {
    delete doc.trueground;
    changed = true;
  }
  for (const [name, entry] of Object.entries(doc)) {
    if (!entry || typeof entry !== "object") continue;
    let entryChanged = false;
    for (const evKey of ["PreInvocation", "Stop"]) {
      if (!Array.isArray(entry[evKey])) continue;
      const res = stripTruegroundFromFlatHookList(entry[evKey], cleanLegacy);
      if (res.removed) {
        entryChanged = true;
        changed = true;
      }
      if (res.list.length === 0) delete entry[evKey];
      else entry[evKey] = res.list;
    }
    if (entryChanged && Object.keys(entry).filter((k) => k !== "enabled").length === 0) {
      delete doc[name];
    }
  }
  if (changed) writeJsonAtomic(filePath, doc);
  return { filePath, removed: changed };
}

function mergeJsonMcpServer(filePath, serverKey, serverConfig, rootKey = "mcpServers") {
  const doc = fs.existsSync(filePath) ? (readRawJsonFile(filePath) || {}) : {};
  if (!doc[rootKey] || typeof doc[rootKey] !== "object") doc[rootKey] = {};
  doc[rootKey][serverKey] = serverConfig;
  writeJsonAtomic(filePath, doc);
  return { filePath, key: `${rootKey}.${serverKey}` };
}

function removeJsonMcpServer(filePath, serverKey, rootKey = "mcpServers") {
  if (!fs.existsSync(filePath)) return { filePath, removed: false };
  const doc = readRawJsonFile(filePath);
  if (!doc || !doc[rootKey] || typeof doc[rootKey] !== "object" || !(serverKey in doc[rootKey])) {
    return { filePath, removed: false };
  }
  delete doc[rootKey][serverKey];
  writeJsonAtomic(filePath, doc);
  return { filePath, removed: true };
}

function buildMcpSpec(cliPath, scope, stateDir) {
  const spec = resolveInvocationSpec(cliPath);
  const args = [...spec.prefixArgs, "mcp"];
  if (scope === "local" && stateDir) {
    args.push("--state", path.resolve(stateDir).replace(/\\/g, "/"));
  }
  return {
    ephemeral: spec.ephemeral,
    command: spec.command,
    args,
    hookPrefix: spec.hookPrefix
  };
}

function buildCodexTomlBlock(mcpSpec) {
  const argsToml = mcpSpec.args.map((a) => JSON.stringify(a)).join(", ");
  return [
    TOML_START,
    "[mcp_servers.trueground]",
    `command = ${JSON.stringify(mcpSpec.command)}`,
    `args = [${argsToml}]`,
    "tool_timeout_sec = 420",
    TOML_END
  ].join("\n");
}

function ensureLocalGitignore(workspaceRoot) {
  const gitMarker = path.join(workspaceRoot, ".git");
  if (!fs.existsSync(gitMarker)) return { checked: false, updated: false, file: null };
  const giPath = path.join(workspaceRoot, ".gitignore");
  const existing = fs.existsSync(giPath) ? fs.readFileSync(giPath, "utf8").replace(/^\uFEFF/, "") : "";
  let ignoredAll = false;
  for (const rawLine of existing.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (/^\/?\.trueground\/?$/.test(line)) ignoredAll = true;
    else if (/^!\/?\.trueground(?:\/.*)?$/.test(line)) ignoredAll = false;
  }
  if (ignoredAll) {
    return { checked: true, updated: false, file: giPath };
  }
  const block = "# Trueground local state (prompts and reviews)\n.trueground/\n";
  const next = existing.trim().length > 0 ? `${existing.replace(/\s*$/, "")}\n\n${block}` : block;
  writeTextAtomic(giPath, next);
  return { checked: true, updated: true, file: giPath };
}

function removeCursorRuleBlock(rulePath) {
  if (!fs.existsSync(rulePath)) return { filePath: rulePath, removed: false };
  const existing = fs.readFileSync(rulePath, "utf8").replace(/^\uFEFF/, "");
  const re = new RegExp(`\\n*${escapeRegExp(PROMPT_START)}[\\s\\S]*?${escapeRegExp(PROMPT_END)}\\n*`, "m");
  if (!re.test(existing)) return { filePath: rulePath, removed: false };
  const cleaned = existing.replace(re, "\n\n").replace(/^\n+/, "").replace(/\n{3,}/g, "\n\n").trim();
  const defaultHeaderOnly = /^---\s*\ndescription:\s*Independent oversight and ground-truth checks via Trueground MCP\s*\nalwaysApply:\s*true\s*\n---$/.test(cleaned);
  if (!cleaned || defaultHeaderOnly) {
    fs.rmSync(rulePath, { force: true });
  } else {
    writeTextAtomic(rulePath, `${cleaned}\n`);
  }
  return { filePath: rulePath, removed: true };
}

export function recommendCrossVendorPanel(providers, primaryHost = "claude", models = null) {
  const hostVendor = inferVendor(primaryHost);
  const firstParty = [
    { provider: "codex", model: "gpt-6.2-sol", reasoning_effort: "medium" },
    { provider: "claude", model: "sonnet", reasoning_effort: "high" },
    { provider: "gemini", model: "auto", reasoning_effort: null }
  ];
  const wrappers = [
    { provider: "opencode", model: null, reasoning_effort: null },
    { provider: "copilot", model: "claude-sonnet-5-6", reasoning_effort: null },
    { provider: "cursor-agent", model: null, reasoning_effort: null },
    { provider: "amp", model: "smart", reasoning_effort: null },
    { provider: "cline", model: "claude-sonnet-5-6", reasoning_effort: "medium" },
    { provider: "pi", model: null, reasoning_effort: "medium" },
    { provider: "openai-compatible", model: "gpt-6.2-sol", reasoning_effort: null }
  ];
  const seenVendors = new Set();
  const opposite = [];
  const tryAdd = (cand) => {
    if (!providers?.[cand.provider]?.available) return;
    if (models?.[cand.provider]?.authenticated === false) return;
    const v = inferVendor(cand.provider, cand.model);
    if (v === hostVendor || seenVendors.has(v)) return;
    seenVendors.add(v);
    opposite.push({ ...cand, vendor: v });
  };
  for (const cand of firstParty) tryAdd(cand);
  if (opposite.length < 2) {
    for (const cand of wrappers) {
      tryAdd(cand);
      if (opposite.length >= 2) break;
    }
  }
  return opposite;
}

export function recommendModels(providers, primaryHost = "claude") {
  const has = (p) => Boolean(providers?.[p]?.available);
  const withTriage = (rec) => ({
    ...rec,
    triage: {
      enabled: true,
      provider: "auto",
      resolved_provider: rec.reviewer.provider,
      resolved_model: pickTriageModel(rec.reviewer.provider, { fallbackModel: rec.reviewer.model }),
      min_risk_score: 7,
      forward_on_web_check: true
    }
  });
  if (primaryHost === "codex") {
    if (has("claude") && has("codex")) {
      return withTriage({
        reviewer: { provider: "claude", model: "sonnet", reasoning_effort: "high" },
        verifier: { provider: "codex", model: "gpt-6.2-sol", reasoning_effort: "medium", enabled: true },
        note: "Cross-model pair: Pass 0 fast triage -> Claude Sonnet scout reviews Codex work -> Codex Sol verifies material findings."
      });
    }
    if (has("gemini") && has("codex")) {
      return withTriage({
        reviewer: { provider: "gemini", model: null, reasoning_effort: null },
        verifier: { provider: "codex", model: "gpt-6.2-sol", reasoning_effort: "medium", enabled: true },
        note: "Cross-model pair: Pass 0 fast triage -> Gemini reviews Codex work -> Codex Sol verifies."
      });
    }
  }
  if (primaryHost === "gemini" || primaryHost === "antigravity") {
    if (has("codex") && has("claude")) {
      return withTriage({
        reviewer: { provider: "codex", model: "gpt-6.2-sol", reasoning_effort: "medium" },
        verifier: { provider: "claude", model: "sonnet", reasoning_effort: null, enabled: true },
        note: "Cross-model pair: Pass 0 Luna triage -> Codex Sol scout (full live web) -> Claude Sonnet judge."
      });
    }
    if (has("codex")) {
      return withTriage({
        reviewer: { provider: "codex", model: "gpt-6.2-sol", reasoning_effort: "medium" },
        verifier: { provider: has("gemini") ? "gemini" : "codex", model: null, reasoning_effort: null, enabled: true },
        note: "Cross-model pair: Pass 0 Luna triage -> Codex Sol reviews work in read-only sandbox."
      });
    }
    if (has("claude")) {
      return withTriage({
        reviewer: { provider: "claude", model: "sonnet", reasoning_effort: "high" },
        verifier: { provider: has("gemini") ? "gemini" : "claude", model: has("gemini") ? null : "sonnet", reasoning_effort: null, enabled: true },
        note: "Cross-model pair: Pass 0 Haiku triage -> Claude Sonnet reviews work in read-only isolation."
      });
    }
  }
  if (has("codex") && has("claude")) {
    return withTriage({
      reviewer: { provider: "codex", model: "gpt-6.2-sol", reasoning_effort: "medium" },
      verifier: { provider: "claude", model: "sonnet", reasoning_effort: null, enabled: true },
      note: "Cross-model pair: Pass 0 Luna triage -> Codex Sol scout (full live web) -> Claude Sonnet judge."
    });
  }
  if (has("claude") && has("gemini")) {
    return withTriage({
      reviewer: { provider: "gemini", model: null, reasoning_effort: null },
      verifier: { provider: "claude", model: "sonnet", reasoning_effort: null, enabled: true },
      note: "Cross-model pair: Pass 0 Flash Lite triage -> Gemini reviews in read-only plan mode -> Claude Sonnet verifies."
    });
  }
  if (has("claude")) {
    return withTriage({
      reviewer: { provider: "claude", model: "sonnet", reasoning_effort: "high" },
      verifier: { provider: "claude", model: "sonnet", reasoning_effort: "medium", enabled: true },
      note: "Single-provider isolated mode: Pass 0 Haiku triage -> Claude Sonnet reviews in isolated read-only subprocess. Add codex or gemini anytime for cross-model review."
    });
  }
  if (has("codex")) {
    return withTriage({
      reviewer: { provider: "codex", model: "gpt-6.2-sol", reasoning_effort: "medium" },
      verifier: { provider: "codex", model: "gpt-6.2-sol", reasoning_effort: "low", enabled: true },
      note: "Single-provider isolated mode: Pass 0 Luna triage -> Codex Sol reviews in isolated read-only sandbox. Add claude or gemini anytime for cross-model review."
    });
  }
  if (has("gemini")) {
    return withTriage({
      reviewer: { provider: "gemini", model: null, reasoning_effort: null },
      verifier: { provider: "gemini", model: null, reasoning_effort: null, enabled: true },
      note: "Single-provider isolated mode: Pass 0 Flash Lite triage -> Gemini reviews in read-only plan mode."
    });
  }
  if (has("opencode")) {
    return withTriage({
      reviewer: { provider: "opencode", model: null, reasoning_effort: null },
      verifier: { provider: "opencode", model: null, reasoning_effort: null, enabled: true },
      note: "Single-provider isolated mode via OpenCode with fast Pass 0 triage."
    });
  }
  if (has("copilot")) {
    return withTriage({
      reviewer: { provider: "copilot", model: "claude-sonnet-5-6", reasoning_effort: null },
      verifier: { provider: "copilot", model: "claude-sonnet-5-6", reasoning_effort: null, enabled: true },
      note: "Single-provider isolated mode via GitHub Copilot CLI."
    });
  }
  if (has("cursor-agent")) {
    return withTriage({
      reviewer: { provider: "cursor-agent", model: null, reasoning_effort: null },
      verifier: { provider: "cursor-agent", model: null, reasoning_effort: null, enabled: true },
      note: "Single-provider isolated mode via Cursor CLI."
    });
  }
  if (has("amp")) {
    return withTriage({
      reviewer: { provider: "amp", model: "smart", reasoning_effort: null },
      verifier: { provider: "amp", model: "smart", reasoning_effort: null, enabled: true },
      note: "Single-provider isolated mode via Sourcegraph Amp CLI (fast Pass 0 triage -> smart scout)."
    });
  }
  if (has("cline")) {
    return withTriage({
      reviewer: { provider: "cline", model: "claude-sonnet-5-6", reasoning_effort: "medium" },
      verifier: { provider: "cline", model: "claude-sonnet-5-6", reasoning_effort: "low", enabled: true },
      note: "Single-provider isolated mode via Cline CLI."
    });
  }
  if (has("pi")) {
    return withTriage({
      reviewer: { provider: "pi", model: null, reasoning_effort: "medium" },
      verifier: { provider: "pi", model: null, reasoning_effort: "low", enabled: true },
      note: "Single-provider isolated mode via Pi CLI."
    });
  }
  if (has("openai-compatible")) {
    return withTriage({
      reviewer: { provider: "openai-compatible", model: "gpt-6.2-sol", reasoning_effort: null },
      verifier: { provider: "openai-compatible", model: "gpt-6.2-sol", reasoning_effort: null, enabled: true },
      note: "API mode via OPENAI_API_KEY / OPENROUTER_API_KEY (or --base-url)."
    });
  }
  return withTriage({
    reviewer: { provider: "claude", model: "sonnet", reasoning_effort: "high" },
    verifier: { provider: "none", model: null, reasoning_effort: null, enabled: false },
    note: "No provider CLI or API key detected yet. Install claude, codex, gemini, opencode, copilot, cursor-agent, amp, cline, pi, or set OPENAI_API_KEY."
  });
}

export function detectEnvironment({ cwd = process.cwd(), homeDir = os.homedir(), providersOverride = null, primaryHostOverride = null } = {}) {
  const providers = providersOverride || detectProviders();
  const { root, localStateDir } = findWorkspaceRoot(cwd);
  const globalDir = homeDir === os.homedir() ? defaultGlobalStateDir() : path.join(homeDir, ".trueground");
  const hosts = {
    claude: {
      detected: Boolean(providers.claude?.available || fs.existsSync(path.join(homeDir, ".claude"))),
      supports_hooks: true,
      global_files: [path.join(homeDir, ".claude", "settings.json"), path.join(homeDir, ".claude.json")],
      local_files: [path.join(root, ".claude", "settings.local.json"), path.join(root, ".mcp.json")]
    },
    codex: {
      detected: Boolean(providers.codex?.available || fs.existsSync(path.join(homeDir, ".codex"))),
      supports_hooks: true,
      global_files: [path.join(homeDir, ".codex", "config.toml"), path.join(homeDir, ".codex", "hooks.json"), path.join(homeDir, ".codex", "AGENTS.md")],
      local_files: [path.join(root, ".codex", "config.toml"), path.join(root, ".codex", "hooks.json"), path.join(root, "AGENTS.md")]
    },
    gemini: {
      detected: Boolean(providers.gemini?.available || fs.existsSync(path.join(homeDir, ".gemini", "settings.json"))),
      supports_hooks: true,
      global_files: [path.join(homeDir, ".gemini", "settings.json"), path.join(homeDir, ".gemini", "GEMINI.md")],
      local_files: [path.join(root, ".gemini", "settings.json"), path.join(root, "GEMINI.md")]
    },
    cursor: {
      detected: Boolean(providers["cursor-agent"]?.available || fs.existsSync(path.join(homeDir, ".cursor"))),
      supports_hooks: true,
      global_files: [path.join(homeDir, ".cursor", "mcp.json"), path.join(homeDir, ".cursor", "hooks.json")],
      local_files: [path.join(root, ".cursor", "mcp.json"), path.join(root, ".cursor", "hooks.json"), path.join(root, ".cursor", "rules", "trueground.mdc")]
    },
    antigravity: {
      detected:
        fs.existsSync(path.join(homeDir, ".gemini", "config")) ||
        fs.existsSync(path.join(homeDir, ".gemini", "antigravity")),
      supports_hooks: true,
      global_files: [
        path.join(homeDir, ".gemini", "config", "mcp_config.json"),
        path.join(homeDir, ".gemini", "config", "hooks.json")
      ],
      local_files: [
        path.join(root, ".agents", "hooks.json"),
        path.join(root, ".mcp.json"),
        path.join(root, "AGENTS.md")
      ]
    },
    opencode: {
      detected: Boolean(providers.opencode?.available || fs.existsSync(path.join(homeDir, ".config", "opencode"))),
      supports_hooks: false,
      global_files: [path.join(homeDir, ".config", "opencode", "opencode.json")],
      local_files: [path.join(root, "opencode.json"), path.join(root, "AGENTS.md")]
    },
    copilot: {
      detected: Boolean(providers.copilot?.available || fs.existsSync(path.join(homeDir, ".copilot")) || fs.existsSync(path.join(root, ".github"))),
      supports_hooks: false,
      global_files: [path.join(homeDir, ".copilot", "mcp-config.json")],
      local_files: [path.join(root, ".copilot", "mcp-config.json"), path.join(root, ".github", "copilot-instructions.md")]
    },
    amp: {
      detected: Boolean(providers.amp?.available || fs.existsSync(path.join(homeDir, ".config", "amp"))),
      supports_hooks: false,
      global_files: [path.join(homeDir, ".config", "amp", "settings.json"), path.join(homeDir, ".config", "amp", "AGENTS.md")],
      local_files: [path.join(root, ".amp", "settings.json"), path.join(root, "AGENTS.md")]
    },
    cline: {
      detected: Boolean(providers.cline?.available || fs.existsSync(path.join(homeDir, ".cline"))),
      supports_hooks: false,
      global_files: [path.join(homeDir, ".cline", "data", "settings", "cline_mcp_settings.json")],
      local_files: [path.join(root, ".clinerules", "trueground.md")]
    },
    pi: {
      detected: Boolean(providers.pi?.available || fs.existsSync(path.join(homeDir, ".pi"))),
      supports_hooks: false,
      global_files: [path.join(homeDir, ".pi", "agent", "AGENTS.md")],
      local_files: [path.join(root, "AGENTS.md")]
    }
  };

  const detectedHosts = Object.entries(hosts).filter(([, v]) => v.detected).map(([k]) => k);
  const primaryHost =
    primaryHostOverride && SUPPORTED_HOSTS.includes(String(primaryHostOverride).toLowerCase())
      ? String(primaryHostOverride).toLowerCase()
      : (detectedHosts.includes("claude") ? "claude" : (detectedHosts[0] || "claude"));
  const recommendedModels = recommendModels(providers, primaryHost);
  const recommendedMode = HOOK_CAPABLE_HOSTS.has(primaryHost) ? "hooks+mcp" : "prompt+mcp";
  const revModelFlag = recommendedModels.reviewer.model ? ` --model ${recommendedModels.reviewer.model}` : "";
  const revEffortFlag = recommendedModels.reviewer.reasoning_effort ? ` --effort ${recommendedModels.reviewer.reasoning_effort}` : "";
  const verFlag = recommendedModels.verifier.enabled
    ? ` --verifier ${recommendedModels.verifier.provider}${recommendedModels.verifier.model ? ` --verifier-model ${recommendedModels.verifier.model}` : ""}`
    : " --no-verifier";

  const models = getQuickProviderModels(providers, { stateDir: localStateDir || globalDir, homeDir });
  const crossPanel = recommendCrossVendorPanel(providers, primaryHost, models);
  const panelSpecs = crossPanel.map((p) => `${p.provider}${p.model ? `:${p.model}` : ""}`);
  const panelCommand =
    crossPanel.length >= 2
      ? `trueground setup --non-interactive --scope global --mode ${recommendedMode} --host ${primaryHost} --overseers ${panelSpecs.join(",")} --strategy all${verFlag}`
      : null;

  return {
    node: process.version,
    platform: process.platform,
    cwd: path.resolve(cwd),
    workspace_root: root,
    global_state_dir: globalDir,
    global_configured: fs.existsSync(path.join(globalDir, "config.json")),
    local_state_dir: localStateDir,
    local_configured: Boolean(localStateDir),
    providers,
    models,
    hosts,
    detected_hosts: detectedHosts,
    recommended: {
      scope: "global",
      mode: recommendedMode,
      hosts: detectedHosts.length > 0 ? [primaryHost] : ["claude"],
      reviewer: recommendedModels.reviewer,
      verifier: recommendedModels.verifier,
      triage: recommendedModels.triage,
      panel: crossPanel,
      note: recommendedModels.note,
      command: `trueground setup --non-interactive --scope global --mode ${recommendedMode} --host ${primaryHost} --reviewer ${recommendedModels.reviewer.provider}${revModelFlag}${revEffortFlag}${verFlag}`,
      ...(panelCommand ? { panel_command: panelCommand } : {})
    }
  };
}

export function installHost({
  host,
  scope = "global",
  mode = "hooks+mcp",
  cliPath,
  stateDir,
  cwd = process.cwd(),
  homeDir = os.homedir(),
  cleanLegacy = false
}) {
  if (!SUPPORTED_HOSTS.includes(host)) {
    throw new TruegroundError("INVALID_HOST", `Unsupported host "${host}". Supported: ${SUPPORTED_HOSTS.join(", ")}.`, 2);
  }
  if (!VALID_SCOPES.has(scope)) throw new TruegroundError("INVALID_SCOPE", `Invalid scope "${scope}".`, 2);
  if (!VALID_MODES.has(mode)) throw new TruegroundError("INVALID_MODE", `Invalid mode "${mode}".`, 2);

  const workspaceRoot = findWorkspaceRoot(cwd).root;
  const mcpSpec = buildMcpSpec(cliPath, scope, stateDir);
  const mcpEntry = { command: mcpSpec.command, args: mcpSpec.args };
  const changes = [];
  const warnings = [];
  if (mcpSpec.ephemeral) {
    warnings.push("Running from a temporary npx cache; wired using 'npx -y trueground@latest'. Install globally ('npm install -g trueground') for fastest zero-latency hooks and MCP startup.");
  }

  if (host === "claude") {
    const settingsPath =
      scope === "global"
        ? path.join(homeDir, ".claude", "settings.json")
        : path.join(workspaceRoot, ".claude", "settings.local.json");
    const mcpPath =
      scope === "global"
        ? path.join(homeDir, ".claude.json")
        : path.join(workspaceRoot, ".mcp.json");
    const promptPath =
      scope === "global"
        ? path.join(homeDir, ".claude", "CLAUDE.md")
        : path.join(workspaceRoot, "CLAUDE.md");

    mergeJsonMcpServer(mcpPath, "trueground", mcpEntry, "mcpServers");
    changes.push({ kind: "mcp", file: mcpPath });

    if (mode === "hooks+mcp") {
      const settings = fs.existsSync(settingsPath) ? (readRawJsonFile(settingsPath) || {}) : {};
      if (!settings.hooks || typeof settings.hooks !== "object") settings.hooks = {};
      const stateFlag = scope === "local" ? ` --state ${formatShellArg(path.resolve(stateDir).replace(/\\/g, "/"))}` : "";
      const upCmd = `${mcpSpec.hookPrefix} hook user-prompt${stateFlag}`;
      const stopCmd = `${mcpSpec.hookPrefix} hook stop${stateFlag}`;

      const upList = stripTruegroundFromHookList(settings.hooks.UserPromptSubmit, cleanLegacy).list;
      upList.push({ hooks: [{ type: "command", command: upCmd, timeout: 10 }] });
      settings.hooks.UserPromptSubmit = upList;

      const stopList = stripTruegroundFromHookList(settings.hooks.Stop, cleanLegacy).list;
      stopList.push({ hooks: [{ type: "command", command: stopCmd, timeout: 300 }] });
      settings.hooks.Stop = stopList;

      writeJsonAtomic(settingsPath, settings);
      changes.push({ kind: "hooks", file: settingsPath, commands: { UserPromptSubmit: upCmd, Stop: stopCmd } });
      removeMarkedBlock(promptPath, PROMPT_START, PROMPT_END);
    } else {
      if (fs.existsSync(settingsPath)) {
        const settings = readRawJsonFile(settingsPath) || {};
        if (settings.hooks && typeof settings.hooks === "object") {
          let changed = false;
          for (const key of ["UserPromptSubmit", "Stop"]) {
            if (!Array.isArray(settings.hooks[key])) continue;
            const res = stripTruegroundFromHookList(settings.hooks[key], cleanLegacy);
            if (res.removed) changed = true;
            if (res.list.length === 0) delete settings.hooks[key];
            else settings.hooks[key] = res.list;
          }
          if (changed) {
            writeJsonAtomic(settingsPath, settings);
            changes.push({ kind: "hooks_removed", file: settingsPath });
          }
        }
      }
      if (mode === "prompt+mcp") {
        upsertMarkedBlock(promptPath, PROMPT_START, PROMPT_END, buildPromptBlock());
        changes.push({ kind: "prompt", file: promptPath });
      } else {
        removeMarkedBlock(promptPath, PROMPT_START, PROMPT_END);
      }
    }
    return { host, scope, mode, changes, warnings };
  }

  // Non-hook hosts gracefully downgrade hooks+mcp to prompt+mcp with an honest note.
  const effectiveMode = mode === "hooks+mcp" && !HOOK_CAPABLE_HOSTS.has(host) ? "prompt+mcp" : mode;
  if (effectiveMode !== mode) {
    warnings.push(`Host "${host}" does not support native Stop hooks; configured using prompt+mcp instead.`);
  }

  const stateFlag = scope === "local" ? ` --state ${formatShellArg(path.resolve(stateDir).replace(/\\/g, "/"))}` : "";

  if (host === "codex") {
    const tomlPath =
      scope === "global"
        ? path.join(homeDir, ".codex", "config.toml")
        : path.join(workspaceRoot, ".codex", "config.toml");
    const hooksPath =
      scope === "global"
        ? path.join(homeDir, ".codex", "hooks.json")
        : path.join(workspaceRoot, ".codex", "hooks.json");
    const promptPath =
      scope === "global"
        ? path.join(homeDir, ".codex", "AGENTS.md")
        : path.join(workspaceRoot, "AGENTS.md");
    upsertMarkedBlock(tomlPath, TOML_START, TOML_END, buildCodexTomlBlock(mcpSpec));
    changes.push({ kind: "mcp", file: tomlPath });
    if (effectiveMode === "hooks+mcp") {
      const hooksDoc = fs.existsSync(hooksPath) ? (readRawJsonFile(hooksPath) || {}) : {};
      if (!hooksDoc.hooks || typeof hooksDoc.hooks !== "object") hooksDoc.hooks = {};
      const upCmd = `${mcpSpec.hookPrefix} hook user-prompt --host codex${stateFlag}`;
      const stopCmd = `${mcpSpec.hookPrefix} hook stop --host codex${stateFlag}`;
      const upList = stripTruegroundFromHookList(hooksDoc.hooks.UserPromptSubmit, cleanLegacy).list;
      upList.push({ hooks: [{ type: "command", command: upCmd, timeout: 10 }] });
      hooksDoc.hooks.UserPromptSubmit = upList;
      const stopList = stripTruegroundFromHookList(hooksDoc.hooks.Stop, cleanLegacy).list;
      stopList.push({ hooks: [{ type: "command", command: stopCmd, timeout: 300 }] });
      hooksDoc.hooks.Stop = stopList;
      writeJsonAtomic(hooksPath, hooksDoc);
      changes.push({ kind: "hooks", file: hooksPath, commands: { UserPromptSubmit: upCmd, Stop: stopCmd } });
      removeMarkedBlock(promptPath, PROMPT_START, PROMPT_END);
    } else {
      if (removeGroupedHooksFromJson(hooksPath, ["UserPromptSubmit", "Stop"], cleanLegacy).removed) {
        changes.push({ kind: "hooks_removed", file: hooksPath });
      }
      if (effectiveMode === "prompt+mcp") {
        upsertMarkedBlock(promptPath, PROMPT_START, PROMPT_END, buildPromptBlock());
        changes.push({ kind: "prompt", file: promptPath });
      } else {
        removeMarkedBlock(promptPath, PROMPT_START, PROMPT_END);
      }
    }
  } else if (host === "gemini") {
    const settingsPath =
      scope === "global"
        ? path.join(homeDir, ".gemini", "settings.json")
        : path.join(workspaceRoot, ".gemini", "settings.json");
    const promptPath =
      scope === "global"
        ? path.join(homeDir, ".gemini", "GEMINI.md")
        : path.join(workspaceRoot, "GEMINI.md");
    mergeJsonMcpServer(settingsPath, "trueground", mcpEntry, "mcpServers");
    changes.push({ kind: "mcp", file: settingsPath });
    if (effectiveMode === "hooks+mcp") {
      const settings = fs.existsSync(settingsPath) ? (readRawJsonFile(settingsPath) || {}) : {};
      if (!settings.hooks || typeof settings.hooks !== "object") settings.hooks = {};
      const upCmd = `${mcpSpec.hookPrefix} hook user-prompt --host gemini${stateFlag}`;
      const stopCmd = `${mcpSpec.hookPrefix} hook stop --host gemini${stateFlag}`;
      const beforeList = stripTruegroundFromHookList(settings.hooks.BeforeAgent, cleanLegacy).list;
      beforeList.push({
        matcher: "*",
        hooks: [{ name: "trueground-before-agent", type: "command", command: upCmd, timeout: 10000 }]
      });
      settings.hooks.BeforeAgent = beforeList;
      const afterList = stripTruegroundFromHookList(settings.hooks.AfterAgent, cleanLegacy).list;
      afterList.push({
        matcher: "*",
        hooks: [{ name: "trueground-after-agent", type: "command", command: stopCmd, timeout: 275000 }]
      });
      settings.hooks.AfterAgent = afterList;
      writeJsonAtomic(settingsPath, settings);
      changes.push({ kind: "hooks", file: settingsPath, commands: { BeforeAgent: upCmd, AfterAgent: stopCmd } });
      removeMarkedBlock(promptPath, PROMPT_START, PROMPT_END);
    } else {
      if (removeGroupedHooksFromJson(settingsPath, ["BeforeAgent", "AfterAgent"], cleanLegacy).removed) {
        changes.push({ kind: "hooks_removed", file: settingsPath });
      }
      if (effectiveMode === "prompt+mcp") {
        upsertMarkedBlock(promptPath, PROMPT_START, PROMPT_END, buildPromptBlock());
        changes.push({ kind: "prompt", file: promptPath });
      } else {
        removeMarkedBlock(promptPath, PROMPT_START, PROMPT_END);
      }
    }
  } else if (host === "cursor") {
    const mcpPath =
      scope === "global"
        ? path.join(homeDir, ".cursor", "mcp.json")
        : path.join(workspaceRoot, ".cursor", "mcp.json");
    const hooksPath =
      scope === "global"
        ? path.join(homeDir, ".cursor", "hooks.json")
        : path.join(workspaceRoot, ".cursor", "hooks.json");
    mergeJsonMcpServer(mcpPath, "trueground", mcpEntry, "mcpServers");
    changes.push({ kind: "mcp", file: mcpPath });
    if (effectiveMode === "hooks+mcp") {
      const hooksDoc = fs.existsSync(hooksPath) ? (readRawJsonFile(hooksPath) || {}) : {};
      if (hooksDoc.version === undefined) hooksDoc.version = 1;
      if (!hooksDoc.hooks || typeof hooksDoc.hooks !== "object") hooksDoc.hooks = {};
      const upCmd = `${mcpSpec.hookPrefix} hook user-prompt --host cursor${stateFlag}`;
      const stopCmd = `${mcpSpec.hookPrefix} hook stop --host cursor${stateFlag}`;
      const upList = stripTruegroundFromFlatHookList(hooksDoc.hooks.beforeSubmitPrompt, cleanLegacy).list;
      upList.push({ command: upCmd });
      hooksDoc.hooks.beforeSubmitPrompt = upList;
      const stopList = stripTruegroundFromFlatHookList(hooksDoc.hooks.stop, cleanLegacy).list;
      stopList.push({ command: stopCmd, loop_limit: 2 });
      hooksDoc.hooks.stop = stopList;
      writeJsonAtomic(hooksPath, hooksDoc);
      changes.push({ kind: "hooks", file: hooksPath, commands: { beforeSubmitPrompt: upCmd, stop: stopCmd } });
      if (scope === "local") {
        removeCursorRuleBlock(path.join(workspaceRoot, ".cursor", "rules", "trueground.mdc"));
      }
    } else {
      if (removeCursorHooksFromJson(hooksPath, cleanLegacy).removed) {
        changes.push({ kind: "hooks_removed", file: hooksPath });
      }
      if (effectiveMode === "prompt+mcp") {
        if (scope === "local") {
          const rulePath = path.join(workspaceRoot, ".cursor", "rules", "trueground.mdc");
          if (fs.existsSync(rulePath)) {
            upsertMarkedBlock(rulePath, PROMPT_START, PROMPT_END, buildPromptBlock());
          } else {
            const ruleContent = [
              "---",
              "description: Independent oversight and ground-truth checks via Trueground MCP",
              "alwaysApply: true",
              "---",
              "",
              buildPromptBlock()
            ].join("\n");
            writeTextAtomic(rulePath, `${ruleContent}\n`);
          }
          changes.push({ kind: "prompt", file: rulePath });
        } else {
          warnings.push("Cursor global rules are configured inside Cursor settings; MCP server was added globally.");
        }
      } else if (scope === "local") {
        removeCursorRuleBlock(path.join(workspaceRoot, ".cursor", "rules", "trueground.mdc"));
      }
    }
  } else if (host === "antigravity") {
    const mcpPath =
      scope === "global"
        ? path.join(homeDir, ".gemini", "config", "mcp_config.json")
        : path.join(workspaceRoot, ".mcp.json");
    const hooksPath =
      scope === "global"
        ? path.join(homeDir, ".gemini", "config", "hooks.json")
        : path.join(workspaceRoot, ".agents", "hooks.json");
    mergeJsonMcpServer(mcpPath, "trueground", mcpEntry, "mcpServers");
    changes.push({ kind: "mcp", file: mcpPath });
    if (effectiveMode === "hooks+mcp") {
      const hooksDoc = fs.existsSync(hooksPath) ? (readRawJsonFile(hooksPath) || {}) : {};
      const upCmd = `${mcpSpec.hookPrefix} hook user-prompt --host antigravity${stateFlag}`;
      const stopCmd = `${mcpSpec.hookPrefix} hook stop --host antigravity${stateFlag}`;
      hooksDoc.trueground = {
        PreInvocation: [{ type: "command", command: upCmd, timeout: 10 }],
        Stop: [{ type: "command", command: stopCmd, timeout: 270 }]
      };
      writeJsonAtomic(hooksPath, hooksDoc);
      changes.push({ kind: "hooks", file: hooksPath, commands: { PreInvocation: upCmd, Stop: stopCmd } });
      if (scope === "local") {
        removeMarkedBlock(path.join(workspaceRoot, "AGENTS.md"), PROMPT_START, PROMPT_END);
      }
    } else {
      if (removeAntigravityHooksFromJson(hooksPath, cleanLegacy).removed) {
        changes.push({ kind: "hooks_removed", file: hooksPath });
      }
      if (effectiveMode === "prompt+mcp") {
        if (scope === "local") {
          const promptPath = path.join(workspaceRoot, "AGENTS.md");
          upsertMarkedBlock(promptPath, PROMPT_START, PROMPT_END, buildPromptBlock());
          changes.push({ kind: "prompt", file: promptPath });
        } else {
          warnings.push("Antigravity global MCP server configured at ~/.gemini/config/mcp_config.json; use --mode hooks+mcp for global automatic oversight or '--scope local --host antigravity' for repo-local AGENTS.md rules.");
        }
      } else if (scope === "local") {
        removeMarkedBlock(path.join(workspaceRoot, "AGENTS.md"), PROMPT_START, PROMPT_END);
      }
    }
  } else if (host === "opencode") {
    const cfgPath =
      scope === "global"
        ? path.join(homeDir, ".config", "opencode", "opencode.json")
        : path.join(workspaceRoot, "opencode.json");
    const promptPath =
      scope === "global"
        ? path.join(homeDir, ".config", "opencode", "AGENTS.md")
        : path.join(workspaceRoot, "AGENTS.md");
    mergeJsonMcpServer(cfgPath, "trueground", { type: "local", command: [mcpSpec.command, ...mcpSpec.args], enabled: true }, "mcp");
    changes.push({ kind: "mcp", file: cfgPath });
    if (effectiveMode === "prompt+mcp") {
      upsertMarkedBlock(promptPath, PROMPT_START, PROMPT_END, buildPromptBlock());
      changes.push({ kind: "prompt", file: promptPath });
    } else {
      removeMarkedBlock(promptPath, PROMPT_START, PROMPT_END);
    }
  } else if (host === "copilot") {
    const mcpPath =
      scope === "global"
        ? path.join(homeDir, ".copilot", "mcp-config.json")
        : path.join(workspaceRoot, ".copilot", "mcp-config.json");
    mergeJsonMcpServer(mcpPath, "trueground", mcpEntry, "mcpServers");
    changes.push({ kind: "mcp", file: mcpPath });
    if (effectiveMode === "prompt+mcp") {
      if (scope === "local") {
        const promptPath = path.join(workspaceRoot, ".github", "copilot-instructions.md");
        upsertMarkedBlock(promptPath, PROMPT_START, PROMPT_END, buildPromptBlock());
        changes.push({ kind: "prompt", file: promptPath });
      } else {
        warnings.push("Copilot global MCP server configured at ~/.copilot/mcp-config.json; Copilot instructions are repo-local (.github/copilot-instructions.md).");
      }
    } else if (scope === "local") {
      removeMarkedBlock(path.join(workspaceRoot, ".github", "copilot-instructions.md"), PROMPT_START, PROMPT_END);
    }
  } else if (host === "amp") {
    const cfgPath =
      scope === "global"
        ? path.join(homeDir, ".config", "amp", "settings.json")
        : path.join(workspaceRoot, ".amp", "settings.json");
    const promptPath =
      scope === "global"
        ? path.join(homeDir, ".config", "amp", "AGENTS.md")
        : path.join(workspaceRoot, "AGENTS.md");
    mergeJsonMcpServer(cfgPath, "trueground", mcpEntry, "amp.mcpServers");
    changes.push({ kind: "mcp", file: cfgPath });
    if (effectiveMode === "prompt+mcp") {
      upsertMarkedBlock(promptPath, PROMPT_START, PROMPT_END, buildPromptBlock());
      changes.push({ kind: "prompt", file: promptPath });
    } else {
      removeMarkedBlock(promptPath, PROMPT_START, PROMPT_END);
    }
  } else if (host === "cline") {
    const globalMcpPath = path.join(homeDir, ".cline", "data", "settings", "cline_mcp_settings.json");
    if (scope === "global") {
      mergeJsonMcpServer(globalMcpPath, "trueground", { ...mcpEntry, disabled: false }, "mcpServers");
      changes.push({ kind: "mcp", file: globalMcpPath });
      if (effectiveMode === "prompt+mcp") {
        warnings.push("Cline MCP server registered globally at ~/.cline/data/settings/cline_mcp_settings.json; add repo-local rules with '--scope local --host cline' if desired.");
      }
    } else {
      const rulePath = path.join(workspaceRoot, ".clinerules", "trueground.md");
      if (effectiveMode === "prompt+mcp") {
        upsertMarkedBlock(rulePath, PROMPT_START, PROMPT_END, buildPromptBlock());
        changes.push({ kind: "prompt", file: rulePath });
      } else {
        removeMarkedBlock(rulePath, PROMPT_START, PROMPT_END);
      }
      warnings.push("Cline stores MCP servers globally (~/.cline/data/settings/cline_mcp_settings.json). Local setup did not edit your global Cline config; run '--scope global --host cline' to register the MCP server.");
    }
  } else if (host === "pi") {
    const promptPath =
      scope === "global"
        ? path.join(homeDir, ".pi", "agent", "AGENTS.md")
        : path.join(workspaceRoot, "AGENTS.md");
    if (effectiveMode === "mcp") {
      warnings.push("Pi uses AGENTS.md + CLI invocation (no built-in MCP server config); --mode mcp made zero prompt edits. Re-run with --mode prompt+mcp to add CLI instructions.");
    } else {
      upsertMarkedBlock(promptPath, PROMPT_START, PROMPT_END, buildPiPromptBlock());
      changes.push({ kind: "prompt", file: promptPath });
      warnings.push("Pi uses AGENTS.md + CLI invocation (no built-in MCP required); wired Trueground CLI review instructions.");
    }
  }

  return { host, scope, mode: effectiveMode, changes, warnings };
}

export function uninstallHost({
  host,
  scope = "global",
  cwd = process.cwd(),
  homeDir = os.homedir(),
  cleanLegacy = false
}) {
  if (!SUPPORTED_HOSTS.includes(host)) {
    throw new TruegroundError("INVALID_HOST", `Unsupported host "${host}".`, 2);
  }
  const workspaceRoot = findWorkspaceRoot(cwd).root;
  const removed = [];

  if (host === "claude") {
    const settingsPath =
      scope === "global"
        ? path.join(homeDir, ".claude", "settings.json")
        : path.join(workspaceRoot, ".claude", "settings.local.json");
    const mcpPath =
      scope === "global"
        ? path.join(homeDir, ".claude.json")
        : path.join(workspaceRoot, ".mcp.json");
    const promptPath =
      scope === "global"
        ? path.join(homeDir, ".claude", "CLAUDE.md")
        : path.join(workspaceRoot, "CLAUDE.md");

    if (fs.existsSync(settingsPath)) {
      const settings = readRawJsonFile(settingsPath) || {};
      if (settings.hooks && typeof settings.hooks === "object") {
        let changed = false;
        for (const key of ["UserPromptSubmit", "Stop"]) {
          if (!Array.isArray(settings.hooks[key])) continue;
          const res = stripTruegroundFromHookList(settings.hooks[key], cleanLegacy);
          if (res.removed) changed = true;
          if (res.list.length === 0) delete settings.hooks[key];
          else settings.hooks[key] = res.list;
        }
        if (changed) {
          writeJsonAtomic(settingsPath, settings);
          removed.push({ kind: "hooks", file: settingsPath });
        }
      }
    }
    if (removeJsonMcpServer(mcpPath, "trueground", "mcpServers").removed) {
      removed.push({ kind: "mcp", file: mcpPath });
    }
    if (removeMarkedBlock(promptPath, PROMPT_START, PROMPT_END).removed) {
      removed.push({ kind: "prompt", file: promptPath });
    }
  } else if (host === "codex") {
    const tomlPath = scope === "global" ? path.join(homeDir, ".codex", "config.toml") : path.join(workspaceRoot, ".codex", "config.toml");
    const hooksPath = scope === "global" ? path.join(homeDir, ".codex", "hooks.json") : path.join(workspaceRoot, ".codex", "hooks.json");
    const promptPath = scope === "global" ? path.join(homeDir, ".codex", "AGENTS.md") : path.join(workspaceRoot, "AGENTS.md");
    if (removeGroupedHooksFromJson(hooksPath, ["UserPromptSubmit", "Stop"], cleanLegacy).removed) removed.push({ kind: "hooks", file: hooksPath });
    if (removeMarkedBlock(tomlPath, TOML_START, TOML_END).removed) removed.push({ kind: "mcp", file: tomlPath });
    if (removeMarkedBlock(promptPath, PROMPT_START, PROMPT_END).removed) removed.push({ kind: "prompt", file: promptPath });
  } else if (host === "gemini") {
    const settingsPath = scope === "global" ? path.join(homeDir, ".gemini", "settings.json") : path.join(workspaceRoot, ".gemini", "settings.json");
    const promptPath = scope === "global" ? path.join(homeDir, ".gemini", "GEMINI.md") : path.join(workspaceRoot, "GEMINI.md");
    if (removeGroupedHooksFromJson(settingsPath, ["BeforeAgent", "AfterAgent"], cleanLegacy).removed) removed.push({ kind: "hooks", file: settingsPath });
    if (removeJsonMcpServer(settingsPath, "trueground", "mcpServers").removed) removed.push({ kind: "mcp", file: settingsPath });
    if (removeMarkedBlock(promptPath, PROMPT_START, PROMPT_END).removed) removed.push({ kind: "prompt", file: promptPath });
  } else if (host === "cursor") {
    const mcpPath = scope === "global" ? path.join(homeDir, ".cursor", "mcp.json") : path.join(workspaceRoot, ".cursor", "mcp.json");
    const hooksPath = scope === "global" ? path.join(homeDir, ".cursor", "hooks.json") : path.join(workspaceRoot, ".cursor", "hooks.json");
    if (removeCursorHooksFromJson(hooksPath, cleanLegacy).removed) removed.push({ kind: "hooks", file: hooksPath });
    if (removeJsonMcpServer(mcpPath, "trueground", "mcpServers").removed) removed.push({ kind: "mcp", file: mcpPath });
    if (scope === "local") {
      const rulePath = path.join(workspaceRoot, ".cursor", "rules", "trueground.mdc");
      if (removeCursorRuleBlock(rulePath).removed) {
        removed.push({ kind: "prompt", file: rulePath });
      }
    }
  } else if (host === "antigravity") {
    const mcpPath =
      scope === "global"
        ? path.join(homeDir, ".gemini", "config", "mcp_config.json")
        : path.join(workspaceRoot, ".mcp.json");
    const hooksPath =
      scope === "global"
        ? path.join(homeDir, ".gemini", "config", "hooks.json")
        : path.join(workspaceRoot, ".agents", "hooks.json");
    if (removeAntigravityHooksFromJson(hooksPath, cleanLegacy).removed) {
      removed.push({ kind: "hooks", file: hooksPath });
    }
    if (removeJsonMcpServer(mcpPath, "trueground", "mcpServers").removed) {
      removed.push({ kind: "mcp", file: mcpPath });
    }
    if (scope === "global") {
      const legacyMcpPath = path.join(homeDir, ".gemini", "antigravity", "mcp_config.json");
      if (removeJsonMcpServer(legacyMcpPath, "trueground", "mcpServers").removed) {
        removed.push({ kind: "mcp", file: legacyMcpPath });
      }
    } else {
      const promptPath = path.join(workspaceRoot, "AGENTS.md");
      if (removeMarkedBlock(promptPath, PROMPT_START, PROMPT_END).removed) removed.push({ kind: "prompt", file: promptPath });
    }
  } else if (host === "opencode") {
    const cfgPath = scope === "global" ? path.join(homeDir, ".config", "opencode", "opencode.json") : path.join(workspaceRoot, "opencode.json");
    const promptPath = scope === "global" ? path.join(homeDir, ".config", "opencode", "AGENTS.md") : path.join(workspaceRoot, "AGENTS.md");
    if (removeJsonMcpServer(cfgPath, "trueground", "mcp").removed) removed.push({ kind: "mcp", file: cfgPath });
    if (removeMarkedBlock(promptPath, PROMPT_START, PROMPT_END).removed) removed.push({ kind: "prompt", file: promptPath });
  } else if (host === "copilot") {
    const mcpPath =
      scope === "global"
        ? path.join(homeDir, ".copilot", "mcp-config.json")
        : path.join(workspaceRoot, ".copilot", "mcp-config.json");
    if (removeJsonMcpServer(mcpPath, "trueground", "mcpServers").removed) removed.push({ kind: "mcp", file: mcpPath });
    if (scope === "local") {
      const promptPath = path.join(workspaceRoot, ".github", "copilot-instructions.md");
      if (removeMarkedBlock(promptPath, PROMPT_START, PROMPT_END).removed) removed.push({ kind: "prompt", file: promptPath });
    }
  } else if (host === "amp") {
    const cfgPath =
      scope === "global"
        ? path.join(homeDir, ".config", "amp", "settings.json")
        : path.join(workspaceRoot, ".amp", "settings.json");
    const promptPath =
      scope === "global"
        ? path.join(homeDir, ".config", "amp", "AGENTS.md")
        : path.join(workspaceRoot, "AGENTS.md");
    if (removeJsonMcpServer(cfgPath, "trueground", "amp.mcpServers").removed) removed.push({ kind: "mcp", file: cfgPath });
    if (removeMarkedBlock(promptPath, PROMPT_START, PROMPT_END).removed) removed.push({ kind: "prompt", file: promptPath });
  } else if (host === "cline") {
    if (scope === "global") {
      const mcpPath = path.join(homeDir, ".cline", "data", "settings", "cline_mcp_settings.json");
      if (removeJsonMcpServer(mcpPath, "trueground", "mcpServers").removed) removed.push({ kind: "mcp", file: mcpPath });
    } else {
      const rulePath = path.join(workspaceRoot, ".clinerules", "trueground.md");
      if (removeMarkedBlock(rulePath, PROMPT_START, PROMPT_END).removed) removed.push({ kind: "prompt", file: rulePath });
    }
  } else if (host === "pi") {
    const promptPath =
      scope === "global"
        ? path.join(homeDir, ".pi", "agent", "AGENTS.md")
        : path.join(workspaceRoot, "AGENTS.md");
    if (removeMarkedBlock(promptPath, PROMPT_START, PROMPT_END).removed) removed.push({ kind: "prompt", file: promptPath });
  }

  return { host, scope, removed };
}

export function setupTrueground({
  cliPath,
  scope = "global",
  mode = "hooks+mcp",
  hosts = ["claude"],
  cwd = process.cwd(),
  homeDir = os.homedir(),
  stateDir = null,
  reviewer = {},
  overseers = null,
  overseerStrategy = null,
  verifier = {},
  triage = {},
  evidenceDir = null,
  allowAgentModelOverride = false,
  cleanLegacy = false
}) {
  if (!VALID_SCOPES.has(scope)) throw new TruegroundError("INVALID_SCOPE", `Invalid scope "${scope}".`, 2);
  if (!VALID_MODES.has(mode)) throw new TruegroundError("INVALID_MODE", `Invalid mode "${mode}".`, 2);

  const workspaceRoot = findWorkspaceRoot(cwd).root;
  const resolvedState =
    stateDir
      ? path.resolve(stateDir)
      : scope === "local"
        ? path.join(workspaceRoot, ".trueground")
        : (homeDir === os.homedir() ? defaultGlobalStateDir() : path.join(homeDir, ".trueground"));

  const cleanHosts = Array.from(new Set((Array.isArray(hosts) ? hosts : [hosts]).map((h) => String(h).trim().toLowerCase()).filter(Boolean)));
  if (cleanHosts.length === 0) throw new TruegroundError("INVALID_HOST", "At least one host is required.", 2);

  const savedCfg = saveConfig(resolvedState, (cur) => ({
    ...cur,
    default_workspace: scope === "local" ? workspaceRoot : cur.default_workspace,
    evidence_dir: evidenceDir ? path.resolve(evidenceDir) : cur.evidence_dir,
    reviewer: {
      ...cur.reviewer,
      ...(reviewer.provider ? { provider: reviewer.provider } : {}),
      ...(reviewer.model !== undefined ? { model: reviewer.model } : {}),
      ...(reviewer.reasoning_effort !== undefined ? { reasoning_effort: reviewer.reasoning_effort } : {}),
      ...(reviewer.web !== undefined ? { web: Boolean(reviewer.web) } : {}),
      ...(reviewer.base_url !== undefined ? { base_url: reviewer.base_url } : {}),
      ...(reviewer.api_key_env !== undefined ? { api_key_env: reviewer.api_key_env } : {})
    },
    ...(overseers !== null ? { overseers: parseOverseerList(overseers) } : {}),
    ...(overseerStrategy ? { overseer_strategy: overseerStrategy } : {}),
    verifier: {
      ...cur.verifier,
      ...(verifier.provider ? { provider: verifier.provider } : {}),
      ...(verifier.model !== undefined ? { model: verifier.model } : {}),
      ...(verifier.reasoning_effort !== undefined ? { reasoning_effort: verifier.reasoning_effort } : {}),
      ...(verifier.base_url !== undefined ? { base_url: verifier.base_url } : {}),
      ...(verifier.api_key_env !== undefined ? { api_key_env: verifier.api_key_env } : {}),
      ...(verifier.enabled !== undefined ? { enabled: Boolean(verifier.enabled) } : {})
    },
    triage: {
      ...cur.triage,
      ...(triage.enabled !== undefined ? { enabled: Boolean(triage.enabled) } : {}),
      ...(triage.provider ? { provider: triage.provider } : {}),
      ...(triage.model !== undefined ? { model: triage.model } : {}),
      ...(triage.reasoning_effort !== undefined ? { reasoning_effort: triage.reasoning_effort } : {}),
      ...(triage.min_risk_score !== undefined ? { min_risk_score: Number(triage.min_risk_score) } : {}),
      ...(triage.forward_on_web_check !== undefined ? { forward_on_web_check: Boolean(triage.forward_on_web_check) } : {}),
      ...(triage.always_review_commit !== undefined ? { always_review_commit: Boolean(triage.always_review_commit) } : {}),
      ...(triage.base_url !== undefined ? { base_url: triage.base_url } : {}),
      ...(triage.api_key_env !== undefined ? { api_key_env: triage.api_key_env } : {})
    },
    policy: {
      ...cur.policy,
      allow_agent_model_override: Boolean(allowAgentModelOverride)
    },
    setup: {
      scope,
      mode,
      hosts: Array.from(new Set([...(cur.setup?.hosts || []), ...cleanHosts]))
    }
  }));

  const gitignore = scope === "local" ? ensureLocalGitignore(workspaceRoot) : null;

  const results = cleanHosts.map((host) =>
    installHost({ host, scope, mode, cliPath, stateDir: resolvedState, cwd: workspaceRoot, homeDir, cleanLegacy })
  );

  return {
    scope,
    mode,
    state_dir: resolvedState,
    config_path: path.join(resolvedState, "config.json"),
    config: savedCfg,
    ...(gitignore ? { gitignore } : {}),
    hosts: results
  };
}

export function uninstallTrueground({
  scope = "global",
  hosts = null,
  cwd = process.cwd(),
  homeDir = os.homedir(),
  stateDir = null,
  cleanLegacy = false
} = {}) {
  const workspaceRoot = findWorkspaceRoot(cwd).root;
  const resolvedState =
    stateDir
      ? path.resolve(stateDir)
      : scope === "local"
        ? path.join(workspaceRoot, ".trueground")
        : (homeDir === os.homedir() ? defaultGlobalStateDir() : path.join(homeDir, ".trueground"));

  let targetHosts = Array.isArray(hosts) && hosts.length > 0 ? hosts : null;
  if (!targetHosts) {
    try {
      const cfg = loadConfig(resolvedState, { layered: false, includeEnv: false });
      if (Array.isArray(cfg.setup?.hosts) && cfg.setup.hosts.length > 0) {
        targetHosts = cfg.setup.hosts;
      }
    } catch {
      // Fall back to all supported hosts.
    }
  }
  if (!targetHosts || targetHosts.length === 0) targetHosts = [...SUPPORTED_HOSTS];

  const results = targetHosts.map((host) => uninstallHost({ host, scope, cwd: workspaceRoot, homeDir, cleanLegacy }));
  return { scope, state_dir: resolvedState, hosts: results };
}
