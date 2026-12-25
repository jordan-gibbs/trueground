import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveOpenAiCompatibleEndpoint } from "./config.mjs";
import { readRawJsonFile, writeJsonAtomic } from "./store.mjs";

export const CATALOG_DATE = "2026-12";
export const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

export const BASELINE_CATALOG = {
  codex: {
    display_name: "OpenAI Codex CLI",
    cli_bin: "codex",
    install_hint: "npm install -g @openai/codex",
    recommended: "gpt-6.2-sol",
    triage_recommended: "gpt-6-luna",
    triage_effort: "low",
    efforts: ["low", "medium", "high", "xhigh"],
    supports_web: true,
    read_only_mode: "native (--sandbox read-only)",
    models: [
      { id: "gpt-6.2-sol", tier: "balanced", note: "Default balanced scout: 48% cheaper than Astra with matching live web search" },
      { id: "gpt-6.3-astra", tier: "flagship", note: "Top frontier reasoning and maximum hard-block adversarial review" },
      { id: "gpt-6.2-astra", tier: "flagship", note: "Previous Astra checkpoint" },
      { id: "gpt-6.1-terra", tier: "specialized", note: "Visual and structured reasoning" },
      { id: "gpt-6.1-sol", tier: "balanced", note: "Balanced GPT-6.1 tier" },
      { id: "gpt-6-luna", tier: "fast", note: "Ultra-low-cost Pass 0 stateless risk triage ($0.10/1M in)" }
    ]
  },
  claude: {
    display_name: "Claude Code CLI",
    cli_bin: "claude",
    install_hint: "npm install -g @anthropic-ai/claude-code",
    recommended: "sonnet",
    triage_recommended: "haiku",
    triage_effort: null,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    supports_web: true,
    read_only_mode: "native (--tools Read,Grep,Glob,WebSearch,WebFetch --permission-mode dontAsk)",
    models: [
      { id: "sonnet", tier: "alias", note: "Recommended balanced reviewer and Pass 3 verifier (resolves to latest Sonnet)" },
      { id: "opus", tier: "alias", note: "Flagship heavy reviewer (resolves to latest Claude Opus)" },
      { id: "haiku", tier: "alias", note: "Low-cost Pass 0 stateless risk triage (resolves to latest Claude Haiku)" },
      { id: "claude-opus-5-6", tier: "flagship", note: "Flagship agentic coding and architecture review" },
      { id: "claude-sonnet-5-6", tier: "balanced", note: "Fast speed/intelligence balance and high-precision Pass 3 judge" },
      { id: "claude-fable-5-2", tier: "flagship", note: "Heavy long-horizon reasoning" },
      { id: "claude-opus-5-5", tier: "previous", note: "Claude Opus 5.5" },
      { id: "claude-sonnet-5-5", tier: "previous", note: "Claude Sonnet 5.5" },
      { id: "claude-haiku-5-5", tier: "fast", note: "Fast low-cost Pass 0 risk triage" }
    ]
  },
  gemini: {
    display_name: "Gemini CLI",
    cli_bin: "gemini",
    install_hint: "npm install -g @google/gemini-cli",
    recommended: "auto",
    triage_recommended: "gemini-3.1-flash-lite",
    triage_effort: null,
    efforts: [],
    supports_web: true,
    read_only_mode: "native (--approval-mode plan)",
    models: [
      { id: "auto", tier: "alias", note: "Let Gemini CLI pick the best available model" },
      { id: "gemini-4-carbon", tier: "flagship", note: "Gemini 4 heavy reasoning flagship (1M context)" },
      { id: "gemini-4-neon", tier: "flagship", note: "Gemini 4 fast frontier coding model (1M context)" },
      { id: "gemini-4-hydrogen", tier: "balanced", note: "High-frequency everyday agent model" },
      { id: "gemini-3.8-flash", tier: "balanced", note: "GA production workhorse" },
      { id: "gemini-3.5-flash", tier: "balanced", note: "Widely available CLI flash model" },
      { id: "gemini-3.1-pro-preview", tier: "flagship", note: "Gemini 3.1 Pro reasoning" },
      { id: "gemini-3.1-flash-lite", tier: "fast", note: "Ultra-fast low-cost Pass 0 triage model" },
      { id: "gemini-2.5-pro", tier: "previous", note: "Stable Gemini 2.5 Pro" }
    ]
  },
  opencode: {
    display_name: "OpenCode CLI",
    cli_bin: "opencode",
    install_hint: "npm install -g opencode-ai",
    recommended: null,
    triage_recommended: "opencode/deepseek-v4.1-flash-free",
    triage_effort: "low",
    efforts: ["low", "medium", "high"],
    supports_web: true,
    read_only_mode: "prompt-enforced isolated run",
    models: [
      { id: "anthropic/claude-opus-5-6", tier: "flagship", note: "Claude Opus 5.6 via OpenCode" },
      { id: "openai/gpt-6.3-astra", tier: "flagship", note: "GPT-6.3 Astra via OpenCode" },
      { id: "google/gemini-4-carbon", tier: "flagship", note: "Gemini 4 Carbon via OpenCode" },
      { id: "google/gemini-4-neon", tier: "flagship", note: "Gemini 4 Neon via OpenCode" },
      { id: "google/gemini-3.8-flash", tier: "balanced", note: "Gemini 3.8 Flash via OpenCode" },
      { id: "opencode/deepseek-v4.1-flash-free", tier: "fast", note: "OpenCode free DeepSeek V4.1 Flash" },
      { id: "opencode/muse-ember-1.1-free", tier: "fast", note: "OpenCode free Muse Ember 1.1" }
    ]
  },
  copilot: {
    display_name: "GitHub Copilot CLI",
    cli_bin: "copilot",
    install_hint: "npm install -g @github/copilot",
    recommended: "claude-sonnet-5-6",
    triage_recommended: "gpt-6-luna",
    triage_effort: null,
    efforts: [],
    supports_web: false,
    read_only_mode: "native (--available-tools view,grep,glob --deny-tool write --deny-tool shell(*))",
    models: [
      { id: "claude-opus-5-6", tier: "flagship", note: "Claude Opus 5.6 via Copilot" },
      { id: "claude-sonnet-5-6", tier: "balanced", note: "Claude Sonnet 5.6 via Copilot" },
      { id: "gpt-6.3-astra", tier: "flagship", note: "GPT-6.3 Astra via Copilot" },
      { id: "gpt-6.2-sol", tier: "balanced", note: "GPT-6.2 Sol via Copilot" },
      { id: "gemini-4-neon", tier: "balanced", note: "Gemini 4 Neon via Copilot" },
      { id: "gpt-6-luna", tier: "fast", note: "Fast low-cost Pass 0 triage via Copilot" },
      { id: "claude-haiku-5-5", tier: "fast", note: "Fast Claude Haiku Pass 0 triage via Copilot" }
    ]
  },
  "cursor-agent": {
    display_name: "Cursor CLI (agent)",
    cli_bin: "agent",
    install_hint: "curl https://cursor.com/install -fsS | bash",
    recommended: null,
    triage_recommended: "composer-1",
    triage_effort: null,
    efforts: [],
    supports_web: true,
    read_only_mode: "native (headless -p without --force)",
    models: [
      { id: "claude-opus-5-6", tier: "flagship", note: "Claude Opus 5.6 via Cursor" },
      { id: "claude-sonnet-5-6", tier: "balanced", note: "Claude Sonnet 5.6 via Cursor" },
      { id: "gpt-6.3-astra", tier: "flagship", note: "GPT-6.3 Astra via Cursor" },
      { id: "gpt-6.2-sol", tier: "balanced", note: "GPT-6.2 Sol via Cursor" },
      { id: "gemini-4-neon", tier: "balanced", note: "Gemini 4 Neon via Cursor" },
      { id: "composer-1", tier: "fast", note: "Cursor Composer fast model" }
    ]
  },
  amp: {
    display_name: "Sourcegraph Amp CLI",
    cli_bin: "amp",
    install_hint: "npm install -g @ampcode/cli",
    recommended: "smart",
    triage_recommended: "fast",
    triage_effort: null,
    efforts: ["low", "medium", "high"],
    supports_web: true,
    read_only_mode: "prompt-enforced execute mode (amp -x)",
    models: [
      { id: "deep", tier: "flagship", note: "Amp deep mode (autonomous research and reasoning)" },
      { id: "smart", tier: "balanced", note: "Amp smart mode (balanced scout)" },
      { id: "fast", tier: "fast", note: "Amp fast mode (low-latency Pass 0 triage)" }
    ]
  },
  cline: {
    display_name: "Cline CLI",
    cli_bin: "cline",
    install_hint: "npm install -g cline",
    recommended: "claude-sonnet-5-6",
    triage_recommended: "deepseek/deepseek-v4.1-flash",
    triage_effort: "low",
    efforts: ["none", "low", "medium", "high", "xhigh"],
    supports_web: true,
    read_only_mode: "native (--plan --auto-approve false)",
    models: [
      { id: "claude-opus-5-6", tier: "flagship", note: "Claude Opus 5.6" },
      { id: "claude-sonnet-5-6", tier: "balanced", note: "Claude Sonnet 5.6" },
      { id: "gpt-6.3-astra", tier: "flagship", note: "GPT-6.3 Astra" },
      { id: "gpt-6.2-sol", tier: "balanced", note: "GPT-6.2 Sol" },
      { id: "gemini-4-neon", tier: "balanced", note: "Gemini 4 Neon" },
      { id: "deepseek/deepseek-v4.1-flash", tier: "fast", note: "DeepSeek V4.1 Flash" }
    ]
  },
  pi: {
    display_name: "Pi Coding Agent CLI",
    cli_bin: "pi",
    install_hint: "npm install -g --ignore-scripts @earendil-works/pi-coding-agent",
    recommended: null,
    triage_recommended: null,
    triage_effort: "low",
    efforts: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
    supports_web: false,
    read_only_mode: "native (--tools read / --no-tools --no-approve)",
    models: [
      { id: "anthropic/claude-opus-5-6", tier: "flagship", note: "Claude Opus 5.6 via Pi" },
      { id: "anthropic/claude-sonnet-5-6", tier: "balanced", note: "Claude Sonnet 5.6 via Pi" },
      { id: "anthropic/claude-haiku-5-5", tier: "fast", note: "Claude Haiku 5.5 via Pi" },
      { id: "openai/gpt-6.3-astra", tier: "flagship", note: "GPT-6.3 Astra via Pi" },
      { id: "openai/gpt-6.2-sol", tier: "balanced", note: "GPT-6.2 Sol via Pi" },
      { id: "openai/gpt-6-luna", tier: "fast", note: "GPT-6 Luna via Pi" },
      { id: "google/gemini-4-carbon", tier: "flagship", note: "Gemini 4 Carbon via Pi" },
      { id: "google/gemini-4-neon", tier: "balanced", note: "Gemini 4 Neon via Pi" },
      { id: "google/gemini-3.1-flash-lite", tier: "fast", note: "Gemini 3.1 Flash Lite via Pi" }
    ]
  },
  "openai-compatible": {
    display_name: "OpenAI-Compatible HTTP API (OpenAI, OpenRouter, Ollama, vLLM)",
    cli_bin: null,
    install_hint: "Set OPENAI_API_KEY, OPENROUTER_API_KEY, or --base-url",
    recommended: "gpt-6.2-sol",
    triage_recommended: "gpt-6-luna",
    triage_effort: null,
    efforts: [],
    supports_web: false,
    read_only_mode: "native (stateless HTTP chat completions)",
    models: [
      { id: "gpt-6.3-astra", tier: "flagship", note: "OpenAI flagship reasoning" },
      { id: "gpt-6.2-sol", tier: "balanced", note: "OpenAI balanced workhorse" },
      { id: "gpt-6-luna", tier: "fast", note: "OpenAI low-cost Pass 0 triage model" },
      { id: "anthropic/claude-opus-5-6", tier: "flagship", note: "OpenRouter: Claude Opus 5.6" },
      { id: "anthropic/claude-sonnet-5-6", tier: "balanced", note: "OpenRouter: Claude Sonnet 5.6" },
      { id: "anthropic/claude-haiku-5-5", tier: "fast", note: "OpenRouter: Claude Haiku 5.5" },
      { id: "google/gemini-4-carbon", tier: "flagship", note: "OpenRouter: Gemini 4 Carbon" },
      { id: "google/gemini-4-neon", tier: "balanced", note: "OpenRouter: Gemini 4 Neon" },
      { id: "deepseek/deepseek-v4.1-flash", tier: "fast", note: "OpenRouter: DeepSeek V4.1 Flash" }
    ]
  }
};

export const PROVIDER_ORDER = Object.keys(BASELINE_CATALOG);

export function inferVendor(provider, model = null) {
  const p = String(provider || "").trim().toLowerCase();
  const m = String(model || "").trim().toLowerCase();
  if (m) {
    if (/(^|\/)(claude|opus|sonnet|haiku|fable)/.test(m) || m.startsWith("anthropic/")) return "anthropic";
    if (/(^|\/)(gpt-|o1|o3|o4|codex)/.test(m) || m.startsWith("openai/")) return "openai";
    if (/(^|\/)gemini/.test(m) || m.startsWith("google/")) return "google";
    if (/(^|\/)deepseek/.test(m) || m.startsWith("deepseek/")) return "deepseek";
    if (/(^|\/)grok/.test(m) || m.startsWith("x-ai/")) return "xai";
    if (/(^|\/)qwen/.test(m) || m.startsWith("qwen/")) return "qwen";
    if (/(^|\/)llama/.test(m) || m.startsWith("meta")) return "meta";
  }
  if (p === "codex") return "openai";
  if (p === "claude") return "anthropic";
  if (p === "gemini" || p === "antigravity") return "google";
  if (p === "copilot") return "github";
  if (p === "amp") return "sourcegraph";
  if (p === "cursor-agent" || p === "cursor") return "cursor";
  return p || "unknown";
}

export function parseOverseerSpec(raw) {
  if (!raw) return null;
  if (typeof raw === "object") {
    const provider = String(raw.provider || "").trim().toLowerCase();
    if (!provider) return null;
    return {
      provider,
      model: raw.model ? String(raw.model).trim() : null,
      reasoning_effort: raw.reasoning_effort ? String(raw.reasoning_effort).trim() : null,
      base_url: raw.base_url ? String(raw.base_url).trim() : null,
      api_key_env: raw.api_key_env ? String(raw.api_key_env).trim() : null
    };
  }
  const s = String(raw).trim();
  if (!s) return null;
  let rest = s;
  let reasoning_effort = null;
  const atIdx = rest.lastIndexOf("@");
  if (atIdx > 0 && !rest.slice(atIdx + 1).includes("/")) {
    reasoning_effort = rest.slice(atIdx + 1).trim() || null;
    rest = rest.slice(0, atIdx).trim();
  }
  const colonIdx = rest.indexOf(":");
  const provider = (colonIdx > 0 ? rest.slice(0, colonIdx) : rest).trim().toLowerCase();
  const model = colonIdx > 0 ? (rest.slice(colonIdx + 1).trim() || null) : null;
  if (!provider) return null;
  return { provider, model, reasoning_effort, base_url: null, api_key_env: null };
}

export function parseOverseerList(input) {
  if (!input) return [];
  const items = Array.isArray(input)
    ? input.flatMap((x) => (typeof x === "string" ? x.split(",") : [x]))
    : typeof input === "string"
      ? input.split(",")
      : [input];
  const out = [];
  const seen = new Set();
  for (const item of items) {
    const parsed = parseOverseerSpec(item);
    if (!parsed) continue;
    const key = `${parsed.provider}:${parsed.model || ""}:${parsed.reasoning_effort || ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(parsed);
  }
  return out;
}

const NON_CHAT_MODEL_RE = /(embedding|embed|tts|audio|image|whisper|transcribe|realtime|live-translate|moderation|dall-e|sora|veo|lyria|nano-banana|aqa)/i;

function runProbeSafe(executable, args, timeoutMs = 6000) {
  try {
    if (process.platform === "win32" && /\.(cmd|bat)$/i.test(executable)) {
      const comspec = process.env.ComSpec || process.env.COMSPEC || "cmd.exe";
      return spawnSync(comspec, ["/d", "/s", "/c", executable, ...args], {
        encoding: "utf8",
        timeout: timeoutMs,
        windowsHide: true,
        shell: false
      });
    }
    return spawnSync(executable, args, {
      encoding: "utf8",
      timeout: timeoutMs,
      windowsHide: true,
      shell: false
    });
  } catch (err) {
    return { error: err, status: -1, stdout: "", stderr: "" };
  }
}

export function parseCodexModelsCache(homeDir = os.homedir()) {
  const codexHome = process.env.CODEX_HOME || path.join(homeDir, ".codex");
  const cachePath = path.join(codexHome, "models_cache.json");
  if (!fs.existsSync(cachePath)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(cachePath, "utf8").replace(/^\uFEFF/, ""));
    const rawList = Array.isArray(data?.models) ? data.models : Array.isArray(data) ? data : [];
    const slugs = [];
    for (const m of rawList) {
      const id = typeof m === "string" ? m : (m?.slug || m?.id || "");
      if (id && !NON_CHAT_MODEL_RE.test(id)) slugs.push(String(id).trim());
    }
    return slugs.length > 0 ? Array.from(new Set(slugs)) : null;
  } catch {
    return null;
  }
}

export function parseGeminiListModelsOutput(text) {
  const out = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    const m = /^\s*([a-z0-9][a-z0-9._-]+)\s+\([^)]+\)\s*$/i.exec(line);
    if (m && !NON_CHAT_MODEL_RE.test(m[1])) {
      out.push(m[1]);
    }
  }
  return Array.from(new Set(out));
}

export function parseOpencodeModelsOutput(text) {
  const out = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (/^[a-z0-9_-]+\/[a-z0-9._:-]+$/i.test(trimmed) && !NON_CHAT_MODEL_RE.test(trimmed)) {
      out.push(trimmed);
    }
  }
  return Array.from(new Set(out));
}

export function parsePiListModelsOutput(text) {
  const raw = String(text || "");
  if (/no models available/i.test(raw)) return { authenticated: false, models: [] };
  const out = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("See:") || trimmed.startsWith("Available") || trimmed.startsWith("provider")) continue;
    const slashMatch = /\b([a-z0-9_-]+\/[a-z0-9._:-]+)\b/i.exec(trimmed);
    if (slashMatch && !NON_CHAT_MODEL_RE.test(slashMatch[1])) {
      out.push(slashMatch[1]);
      continue;
    }
    const cols = trimmed.split(/\s{2,}/).filter(Boolean);
    if (cols.length >= 2 && /^[a-z0-9_-]+$/i.test(cols[0]) && /^[a-z0-9._:-]+$/i.test(cols[1])) {
      const combined = `${cols[0]}/${cols[1]}`;
      if (!NON_CHAT_MODEL_RE.test(combined)) out.push(combined);
    }
  }
  return { authenticated: out.length > 0, models: Array.from(new Set(out)) };
}

export function parseCursorModelsOutput(text) {
  const out = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^available|^models|^error|^usage/i.test(trimmed)) continue;
    const m = /^[-*\s]*([a-z0-9][a-z0-9._/: -]{1,60}?)(?:\s{2,}|\s+\(|$)/i.exec(trimmed);
    if (m) {
      const id = m[1].trim();
      if (id && !NON_CHAT_MODEL_RE.test(id)) out.push(id);
    }
  }
  return Array.from(new Set(out));
}

const TIER_RANK = { alias: 0, flagship: 1, balanced: 2, specialized: 3, fast: 4, previous: 5, available: 6 };

function mergeModels(baselineModels, liveIds) {
  const baseMap = new Map(baselineModels.map((m) => [m.id, m]));
  if (!Array.isArray(liveIds) || liveIds.length === 0) {
    return baselineModels.map((m) => ({ ...m, live: false }));
  }
  const merged = [];
  const seen = new Set();
  for (const id of liveIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    const meta = baseMap.get(id);
    merged.push({
      id,
      tier: meta?.tier || "available",
      note: meta?.note || "Live-detected on this machine",
      live: true
    });
  }
  merged.sort((a, b) => (TIER_RANK[a.tier] ?? 9) - (TIER_RANK[b.tier] ?? 9));
  return merged;
}

const SMALL_TRIAGE_MODEL_RE = /(luna|haiku|flash-lite|flash|mini|nano|composer|fast|3b|4b|7b|8b)/i;

function pickRecommended(provider, models) {
  const baseRec = BASELINE_CATALOG[provider]?.recommended;
  if (baseRec && models.some((m) => m.id === baseRec)) return baseRec;
  const preferred = models.find((m) => m.tier === "balanced") || models.find((m) => m.tier === "flagship") || models.find((m) => m.tier === "alias") || models[0];
  return preferred ? preferred.id : (baseRec || null);
}

export function pickTriageModel(provider, { models = null, baseUrl = null, apiKeyEnv = null, fallbackModel = null, env = process.env } = {}) {
  const prov = String(provider || "").trim().toLowerCase();
  if (!prov || prov === "none") return null;
  if (prov === "fake") return "fake";

  const list = Array.isArray(models)
    ? models.map((m) => (typeof m === "string" ? { id: m, tier: null } : m)).filter((m) => m?.id)
    : [];

  if (prov === "openai-compatible") {
    const ep = resolveOpenAiCompatibleEndpoint({ baseUrl, apiKeyEnv, env });
    if (ep.isCustomEndpoint) {
      const localSmall = list.find((m) => m.tier === "fast" || SMALL_TRIAGE_MODEL_RE.test(m.id));
      return localSmall ? localSmall.id : (fallbackModel || null);
    }
    if (String(ep.baseUrl || "").toLowerCase().includes("openrouter.ai")) {
      const orFast = list.find((m) => m.id === "deepseek/deepseek-v4.1-flash" || m.id === "openai/gpt-6-luna" || m.tier === "fast");
      return orFast ? orFast.id : "deepseek/deepseek-v4.1-flash";
    }
    const oaFast = list.find((m) => m.id === "gpt-6-luna" || m.tier === "fast");
    return oaFast ? oaFast.id : "gpt-6-luna";
  }

  const baseRec = BASELINE_CATALOG[prov]?.triage_recommended ?? null;
  if (list.length > 0) {
    if (baseRec && list.some((m) => m.id === baseRec)) return baseRec;
    const fastTier = list.find((m) => m.tier === "fast");
    if (fastTier) return fastTier.id;
    const nameMatch = list.find((m) => SMALL_TRIAGE_MODEL_RE.test(m.id));
    if (nameMatch) return nameMatch.id;
  }
  return baseRec ?? fallbackModel ?? null;
}

export function resolveTriageTarget(cfg, { models = null, env = process.env } = {}) {
  const t = cfg?.triage || {};
  const enabled = t.enabled !== false && String(t.provider || "auto").trim().toLowerCase() !== "none";
  if (!enabled) {
    return {
      enabled: false,
      provider: "none",
      model: null,
      reasoning_effort: null,
      base_url: null,
      api_key_env: null,
      source: "disabled"
    };
  }

  const rawProv = String(t.provider || "auto").trim().toLowerCase();
  const leadOverseer = Array.isArray(cfg?.overseers) && cfg.overseers.length > 0 ? parseOverseerSpec(cfg.overseers[0]) : null;
  const primaryRevProv = leadOverseer?.provider || cfg?.reviewer?.provider || "codex";
  const primaryRevModel = leadOverseer?.model ?? cfg?.reviewer?.model ?? null;
  const primaryRevBaseUrl = leadOverseer?.base_url || cfg?.reviewer?.base_url || null;
  const primaryRevApiKeyEnv = leadOverseer?.api_key_env || cfg?.reviewer?.api_key_env || null;

  const isAuto = !rawProv || rawProv === "auto";
  const resolvedProv = isAuto ? primaryRevProv : rawProv;
  const inheritCompat =
    resolvedProv === "openai-compatible" &&
    !t.base_url &&
    primaryRevProv === "openai-compatible" &&
    Boolean(primaryRevBaseUrl);
  const baseUrl = t.base_url || (inheritCompat ? primaryRevBaseUrl : null);
  const apiKeyEnv = t.api_key_env || (inheritCompat ? primaryRevApiKeyEnv : null);
  const provModels = models?.[resolvedProv]?.models || null;
  const explicitModel = t.model !== undefined && t.model !== null && String(t.model).trim() ? String(t.model).trim() : null;
  const resolvedModel =
    explicitModel ||
    pickTriageModel(resolvedProv, {
      models: provModels,
      baseUrl,
      apiKeyEnv,
      fallbackModel: resolvedProv === primaryRevProv ? primaryRevModel : null,
      env
    });

  const rawEffort = t.reasoning_effort !== undefined && t.reasoning_effort !== null && String(t.reasoning_effort).trim()
    ? String(t.reasoning_effort).trim()
    : null;
  const resolvedEffort = rawEffort === "auto" || !rawEffort
    ? (BASELINE_CATALOG[resolvedProv]?.triage_effort ?? null)
    : rawEffort === "none"
      ? null
      : rawEffort;

  return {
    enabled: true,
    provider: resolvedProv,
    model: resolvedModel,
    reasoning_effort: resolvedEffort,
    base_url: baseUrl,
    api_key_env: apiKeyEnv,
    source: isAuto ? "auto" : "explicit"
  };
}

function fetchOpenAiCompatibleModelsSync({ baseUrl, apiKeyEnv }) {
  const ep = resolveOpenAiCompatibleEndpoint({ baseUrl, apiKeyEnv });
  if (ep.requiresKey && !ep.apiKey) return null;
  const resolvedBase = ep.baseUrl;
  const keyEnv = ep.apiKeyEnv;

  const helper = `
    const cfg = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    (async () => {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 4500);
      try {
        const headers = {};
        if (cfg.keyEnv && process.env[cfg.keyEnv]) headers["Authorization"] = "Bearer " + process.env[cfg.keyEnv];
        const r = await fetch(cfg.url, { headers, signal: ctrl.signal });
        if (!r.ok) process.exit(1);
        const body = await r.json();
        const items = Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : [];
        const ids = items.map((x) => typeof x === "string" ? x : (x?.id || x?.name || "")).filter(Boolean);
        process.stdout.write(JSON.stringify(ids));
      } finally {
        clearTimeout(t);
      }
    })().catch(() => process.exit(1));
  `;
  const env = { ...process.env };
  const res = spawnSync(process.execPath, ["-e", helper], {
    input: JSON.stringify({ url: `${resolvedBase}/models`, keyEnv }),
    encoding: "utf8",
    timeout: 6000,
    windowsHide: true,
    env
  });
  if (res.error || res.status !== 0) return null;
  try {
    const ids = JSON.parse(res.stdout);
    if (!Array.isArray(ids)) return null;
    const filtered = ids.filter((id) => typeof id === "string" && !NON_CHAT_MODEL_RE.test(id));
    return filtered.length > 0 ? filtered.slice(0, 80) : null;
  } catch {
    return null;
  }
}

export function readCachedModelCatalog(stateDir) {
  if (!stateDir) return null;
  const cachePath = path.join(path.resolve(stateDir), "models-cache.json");
  if (!fs.existsSync(cachePath)) return null;
  try {
    const doc = readRawJsonFile(cachePath);
    if (doc?.schema !== "trueground.models.v1" || !doc.hydrated_at) return null;
    const age = Date.now() - Date.parse(doc.hydrated_at);
    if (!Number.isFinite(age) || age > CACHE_TTL_MS) return null;
    return doc;
  } catch {
    return null;
  }
}

export function hydrateModelCatalog({
  stateDir = null,
  providers = {},
  providerFilter = null,
  refresh = false,
  liveHttp = false,
  baseUrl = null,
  apiKeyEnv = null,
  homeDir = os.homedir(),
  execProbe = runProbeSafe,
  resolveEntry = null
} = {}) {
  if (!refresh && !providerFilter && stateDir) {
    const cached = readCachedModelCatalog(stateDir);
    if (cached) return { ...cached, from_cache: true };
  }

  const targetProviders = providerFilter
    ? [String(providerFilter).trim().toLowerCase()].filter((p) => p in BASELINE_CATALOG)
    : PROVIDER_ORDER;

  const outProviders = {};

  for (const name of targetProviders) {
    const base = BASELINE_CATALOG[name];
    const detected = providers?.[name] || { available: false, version: null, mode: null };
    let liveIds = null;
    let source = "baseline_2026_12";
    let authenticated = detected.available ? true : null;

    if (name === "codex") {
      const fromCache = parseCodexModelsCache(homeDir);
      if (fromCache && fromCache.length > 0) {
        liveIds = fromCache;
        source = "live_codex_cache";
      }
    } else if (name === "gemini" && detected.available) {
      const entry = resolveEntry ? resolveEntry("gemini") : null;
      if (entry) {
        const res = execProbe(entry.executable, [...entry.prefixArgs, "--list-models"], 7000);
        const parsed = parseGeminiListModelsOutput(`${res.stdout || ""}\n${res.stderr || ""}`);
        if (parsed.length > 0) {
          liveIds = parsed;
          source = "live_cli";
        }
      }
    } else if (name === "opencode" && detected.available) {
      const entry = resolveEntry ? resolveEntry("opencode") : null;
      if (entry) {
        const res = execProbe(entry.executable, [...entry.prefixArgs, "models"], 8000);
        const parsed = parseOpencodeModelsOutput(res.stdout || "");
        if (parsed.length > 0) {
          liveIds = parsed;
          source = "live_cli";
        }
      }
    } else if (name === "pi" && detected.available) {
      const entry = resolveEntry ? resolveEntry("pi") : null;
      if (entry) {
        const res = execProbe(entry.executable, [...entry.prefixArgs, "--list-models"], 7000);
        const parsed = parsePiListModelsOutput(`${res.stdout || ""}\n${res.stderr || ""}`);
        authenticated = parsed.authenticated;
        if (parsed.models.length > 0) {
          liveIds = parsed.models;
          source = "live_cli";
        } else if (parsed.authenticated === false) {
          source = "unauthenticated_cli";
        }
      }
    } else if (name === "cursor-agent" && detected.available) {
      const entry = resolveEntry ? resolveEntry("cursor-agent") : null;
      if (entry) {
        const res = execProbe(entry.executable, [...entry.prefixArgs, "models"], 7000);
        const parsed = parseCursorModelsOutput(res.stdout || "");
        if (parsed.length > 0) {
          liveIds = parsed;
          source = "live_cli";
        }
      }
    } else if (name === "openai-compatible" && (liveHttp || refresh) && (detected.available || baseUrl)) {
      const fetched = fetchOpenAiCompatibleModelsSync({ baseUrl, apiKeyEnv });
      if (fetched && fetched.length > 0) {
        liveIds = fetched;
        source = "live_http";
      }
    }

    const models = mergeModels(base.models, liveIds);
    outProviders[name] = {
      display_name: base.display_name,
      available: Boolean(detected.available),
      authenticated,
      version: detected.version || null,
      mode: detected.mode || null,
      install_hint: base.install_hint,
      supports_web: base.supports_web,
      read_only_mode: base.read_only_mode,
      source,
      recommended: pickRecommended(name, models),
      triage_recommended: pickTriageModel(name, { models, baseUrl, apiKeyEnv }),
      efforts: base.efforts,
      total_models: models.length,
      models
    };
  }

  const catalog = {
    schema: "trueground.models.v1",
    catalog_date: CATALOG_DATE,
    hydrated_at: new Date().toISOString(),
    from_cache: false,
    providers: outProviders
  };

  if (stateDir && !providerFilter) {
    try {
      writeJsonAtomic(path.join(path.resolve(stateDir), "models-cache.json"), catalog);
    } catch {
      // Cache write failure is non-fatal.
    }
  }

  return catalog;
}

export function getQuickProviderModels(providers, { stateDir = null, homeDir = os.homedir() } = {}) {
  const cached = stateDir ? readCachedModelCatalog(stateDir) : null;
  const codexLive = parseCodexModelsCache(homeDir);
  const summary = {};
  for (const name of PROVIDER_ORDER) {
    if (!providers?.[name]?.available) continue;
    const cachedProv = cached?.providers?.[name];
    if (cachedProv?.models?.length > 0) {
      summary[name] = {
        recommended: cachedProv.recommended,
        triage_recommended: cachedProv.triage_recommended ?? pickTriageModel(name, { models: cachedProv.models }),
        source: cachedProv.source,
        models: cachedProv.models.slice(0, 12).map((m) => m.id)
      };
      continue;
    }
    if (name === "codex" && codexLive?.length > 0) {
      const mergedCodex = mergeModels(BASELINE_CATALOG.codex.models, codexLive);
      summary[name] = {
        recommended: pickRecommended("codex", mergedCodex),
        triage_recommended: pickTriageModel("codex", { models: mergedCodex }),
        source: "live_codex_cache",
        models: codexLive.slice(0, 12)
      };
      continue;
    }
    const base = BASELINE_CATALOG[name];
    summary[name] = {
      recommended: base.recommended,
      triage_recommended: pickTriageModel(name, { models: base.models }),
      source: "baseline_2026_12",
      models: base.models.slice(0, 12).map((m) => m.id)
    };
  }
  return summary;
}
