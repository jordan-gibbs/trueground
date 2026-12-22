import fs from "node:fs";
import path from "node:path";
import {
  TruegroundError,
  defaultGlobalStateDir,
  findWorkspaceRoot,
  readRawJsonFile,
  resolveContained,
  withProjectLock,
  writeJsonAtomic
} from "./store.mjs";

export const VALID_PROVIDERS = new Set([
  "codex",
  "claude",
  "gemini",
  "opencode",
  "copilot",
  "cursor-agent",
  "amp",
  "cline",
  "pi",
  "openai-compatible",
  "fake"
]);
export const VALID_VERIFIER_PROVIDERS = new Set([
  "codex",
  "claude",
  "gemini",
  "opencode",
  "copilot",
  "cursor-agent",
  "amp",
  "cline",
  "pi",
  "openai-compatible",
  "none",
  "fake"
]);
export const VALID_MODES = new Set(["hooks+mcp", "prompt+mcp", "mcp"]);
export const VALID_SCOPES = new Set(["global", "local"]);
export const VALID_OVERSEER_STRATEGIES = new Set(["all", "rotate"]);

export function defaultConfig() {
  return {
    schema: "trueground.config.v1",
    default_project: "default",
    default_workspace: null,
    evidence_dir: null,
    reviewer: {
      provider: "codex",
      model: "gpt-6.3-astra",
      reasoning_effort: "medium",
      web: true,
      base_url: null,
      api_key_env: null,
      timeout_ms: 180_000
    },
    overseers: [],
    overseer_strategy: "all",
    verifier: {
      provider: "claude",
      model: null,
      reasoning_effort: null,
      enabled: true,
      base_url: null,
      api_key_env: null,
      timeout_ms: 120_000
    },
    hooks: {
      enabled: true,
      block_on_minor: false,
      require_clear_on_commit: true,
      skip_blind_on_stop: true,
      turn_timeout_ms: 110_000,
      total_timeout_ms: 240_000
    },
    policy: {
      allow_agent_model_override: true,
      allow_agent_web_override: true
    },
    ui: {
      port: 4318,
      toast_notifications: false
    },
    setup: {
      scope: "global",
      mode: "hooks+mcp",
      hosts: []
    },
    projects: {}
  };
}

function deepMergeConfig(base, over) {
  if (!over || typeof over !== "object") return structuredClone(base);
  const next = {
    ...structuredClone(base),
    ...over,
    reviewer: { ...base.reviewer, ...(over.reviewer || {}) },
    overseers: Array.isArray(over.overseers) ? structuredClone(over.overseers) : structuredClone(base.overseers || []),
    overseer_strategy: over.overseer_strategy || base.overseer_strategy || "all",
    verifier: { ...base.verifier, ...(over.verifier || {}) },
    hooks: { ...base.hooks, ...(over.hooks || {}) },
    policy: { ...base.policy, ...(over.policy || {}) },
    ui: { ...base.ui, ...(over.ui || {}) },
    setup: { ...base.setup, ...(over.setup || {}) },
    projects: { ...(base.projects || {}), ...(over.projects || {}) }
  };
  // Migrate legacy top-level toast_notifications cleanly.
  if (over.toast_notifications !== undefined && over.ui?.toast_notifications === undefined) {
    next.ui.toast_notifications = Boolean(over.toast_notifications);
  }
  next.schema = "trueground.config.v1";
  return next;
}

function parseBoolEnv(raw) {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const s = String(raw).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(s)) return true;
  if (["0", "false", "no", "off"].includes(s)) return false;
  return undefined;
}

function applyEnvOverrides(cfg, env = process.env) {
  const out = structuredClone(cfg);
  if (env.TRUEGROUND_REVIEWER_PROVIDER) out.reviewer.provider = String(env.TRUEGROUND_REVIEWER_PROVIDER).trim();
  if (env.TRUEGROUND_REVIEWER_MODEL) out.reviewer.model = String(env.TRUEGROUND_REVIEWER_MODEL).trim();
  if (env.TRUEGROUND_REVIEWER_EFFORT) out.reviewer.reasoning_effort = String(env.TRUEGROUND_REVIEWER_EFFORT).trim();
  if (env.TRUEGROUND_REVIEWER_BASE_URL) out.reviewer.base_url = String(env.TRUEGROUND_REVIEWER_BASE_URL).trim();
  if (env.TRUEGROUND_REVIEWER_API_KEY_ENV) out.reviewer.api_key_env = String(env.TRUEGROUND_REVIEWER_API_KEY_ENV).trim();
  const webEnv = parseBoolEnv(env.TRUEGROUND_WEB);
  if (webEnv !== undefined) out.reviewer.web = webEnv;

  if (env.TRUEGROUND_VERIFIER_PROVIDER) out.verifier.provider = String(env.TRUEGROUND_VERIFIER_PROVIDER).trim();
  if (env.TRUEGROUND_VERIFIER_MODEL) out.verifier.model = String(env.TRUEGROUND_VERIFIER_MODEL).trim();
  if (env.TRUEGROUND_VERIFIER_EFFORT) out.verifier.reasoning_effort = String(env.TRUEGROUND_VERIFIER_EFFORT).trim();
  const verEnabled = parseBoolEnv(env.TRUEGROUND_VERIFIER_ENABLED);
  if (verEnabled !== undefined) out.verifier.enabled = verEnabled;

  if (env.TRUEGROUND_OVERSEER_STRATEGY) out.overseer_strategy = String(env.TRUEGROUND_OVERSEER_STRATEGY).trim();
  if (env.TRUEGROUND_OVERSEERS) {
    out.overseers = String(env.TRUEGROUND_OVERSEERS)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => {
        const idx = s.indexOf(":");
        return idx > 0
          ? { provider: s.slice(0, idx).trim().toLowerCase(), model: s.slice(idx + 1).trim() || null, reasoning_effort: null }
          : { provider: s.toLowerCase(), model: null, reasoning_effort: null };
      });
  }

  if (env.TRUEGROUND_EVIDENCE_DIR) out.evidence_dir = path.resolve(env.TRUEGROUND_EVIDENCE_DIR);
  return out;
}

export function readConfigFile(stateDir) {
  const cfgPath = resolveContained(stateDir, "config.json");
  if (!fs.existsSync(cfgPath)) return null;
  try {
    return readRawJsonFile(cfgPath);
  } catch (err) {
    throw new TruegroundError("CORRUPT_CONFIG", `config.json is invalid JSON: ${err.message}`, 1);
  }
}

// Load config for a stateDir; when layered=true and stateDir is local, inherits ~/.trueground/config.json underneath!
export function loadConfig(stateDir, { layered = true, includeEnv = true, cwd = null } = {}) {
  let merged = defaultConfig();
  const globalDir = defaultGlobalStateDir();
  const resolvedState = stateDir ? path.resolve(stateDir) : null;

  if (layered && resolvedState && path.resolve(globalDir).toLowerCase() !== resolvedState.toLowerCase()) {
    const globalParsed = readConfigFile(globalDir);
    if (globalParsed) merged = deepMergeConfig(merged, globalParsed);
  }

  if (resolvedState) {
    const parsed = readConfigFile(resolvedState);
    if (parsed) merged = deepMergeConfig(merged, parsed);
  } else if (cwd) {
    const globalParsed = readConfigFile(globalDir);
    if (globalParsed) merged = deepMergeConfig(merged, globalParsed);
    const { localStateDir } = findWorkspaceRoot(cwd);
    if (localStateDir) {
      const localParsed = readConfigFile(localStateDir);
      if (localParsed) merged = deepMergeConfig(merged, localParsed);
    }
  }

  return includeEnv ? applyEnvOverrides(merged) : merged;
}

export function saveConfig(stateDir, updater) {
  return withProjectLock(stateDir, "__config__", () => {
    const current = deepMergeConfig(defaultConfig(), readConfigFile(stateDir));
    const next = typeof updater === "function" ? updater(current) : deepMergeConfig(current, updater);
    next.schema = "trueground.config.v1";
    validateConfig(next);
    writeJsonAtomic(resolveContained(stateDir, "config.json"), next);
    return next;
  });
}

export function validateConfig(cfg) {
  const revProv = cfg?.reviewer?.provider || "codex";
  if (!VALID_PROVIDERS.has(revProv)) {
    throw new TruegroundError(
      "INVALID_CONFIG",
      `Unsupported reviewer.provider "${revProv}". Supported: ${Array.from(VALID_PROVIDERS).join(", ")}.`,
      2
    );
  }
  const verProv = cfg?.verifier?.provider || "claude";
  if (!VALID_VERIFIER_PROVIDERS.has(verProv)) {
    throw new TruegroundError(
      "INVALID_CONFIG",
      `Unsupported verifier.provider "${verProv}". Supported: ${Array.from(VALID_VERIFIER_PROVIDERS).join(", ")}.`,
      2
    );
  }
  const strat = cfg?.overseer_strategy || "all";
  if (!VALID_OVERSEER_STRATEGIES.has(strat)) {
    throw new TruegroundError(
      "INVALID_CONFIG",
      `Unsupported overseer_strategy "${strat}". Supported: ${Array.from(VALID_OVERSEER_STRATEGIES).join(", ")}.`,
      2
    );
  }
  if (Array.isArray(cfg?.overseers)) {
    for (const ov of cfg.overseers) {
      const p = typeof ov === "string" ? ov.split(":")[0].trim().toLowerCase() : ov?.provider;
      if (!p || !VALID_PROVIDERS.has(p)) {
        throw new TruegroundError(
          "INVALID_CONFIG",
          `Unsupported overseer provider "${p || ""}". Supported: ${Array.from(VALID_PROVIDERS).join(", ")}.`,
          2
        );
      }
    }
  }
  return cfg;
}

export function parseTypedValue(raw) {
  if (typeof raw !== "string") return raw;
  const trimmed = raw.trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed === "null") return null;
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
  if ((trimmed.startsWith("[") && trimmed.endsWith("]")) || (trimmed.startsWith("{") && trimmed.endsWith("}"))) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return raw;
    }
  }
  return raw;
}

export function getConfigPath(cfg, dottedKey) {
  const parts = String(dottedKey || "").split(".").filter(Boolean);
  let cur = cfg;
  for (const p of parts) {
    if (!cur || typeof cur !== "object" || !(p in cur)) return undefined;
    cur = cur[p];
  }
  return cur;
}

export function setConfigKey(stateDir, dottedKey, rawValue) {
  const parts = String(dottedKey || "").split(".").filter(Boolean);
  if (parts.length === 0 || parts.some((p) => p === "__proto__" || p === "constructor" || p === "prototype")) {
    throw new TruegroundError("INVALID_CONFIG_KEY", `Invalid config key "${dottedKey}".`, 2);
  }
  const val = parseTypedValue(rawValue);
  return saveConfig(stateDir, (cur) => {
    const next = structuredClone(cur);
    let target = next;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const k = parts[i];
      if (!target[k] || typeof target[k] !== "object" || Array.isArray(target[k])) {
        target[k] = {};
      }
      target = target[k];
    }
    target[parts[parts.length - 1]] = val;
    return next;
  });
}

export function resetConfig(stateDir) {
  return saveConfig(stateDir, () => defaultConfig());
}
