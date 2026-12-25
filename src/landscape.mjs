import { spawnSync } from "node:child_process";
import { searchLocalEvidence } from "./watch.mjs";

const TRUSTED_LANDSCAPE_HOSTS = new Set(["api.trueground.dev", "trueground.dev", "www.trueground.dev"]);

export const SAVINGS_MODEL = {
  tokens_per_web_search_loop: 4500,
  ms_per_web_search_loop: 9000,
  max_searches_avoided_per_lookup: 4,
  basis: "Conservative estimate: 4,500 tokens and 9s per avoided frontier web-search loop (1 avoided loop per 2 matched verified cards, capped at 4)."
};

export function resolveLandscapeEndpoint({ apiUrl = "https://api.trueground.dev", apiKeyEnv = null, env = process.env } = {}) {
  const rawUrl = String(apiUrl || "https://api.trueground.dev").trim().replace(/\/+$/, "");
  const explicitKeyEnv = apiKeyEnv ? String(apiKeyEnv).trim() : null;
  let hostname = "";
  try {
    hostname = new URL(rawUrl).hostname.toLowerCase();
  } catch {
    hostname = "";
  }
  const isTrustedHost = TRUSTED_LANDSCAPE_HOSTS.has(hostname);
  const isLoopback = hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]";
  const resolvedKeyEnv = explicitKeyEnv || (isTrustedHost ? "TRUEGROUND_API_KEY" : null);
  const apiKey = resolvedKeyEnv ? (env[resolvedKeyEnv] || null) : null;
  return {
    apiUrl: rawUrl,
    apiKeyEnv: resolvedKeyEnv,
    apiKey,
    isTrustedHost,
    isLoopback,
    ready: Boolean(apiKey || isLoopback)
  };
}

export function estimateLandscapeSavings({ cardsUsed = 0, webSearchesRun = 0, latencyMs = 0 } = {}) {
  const n = Math.max(0, Number(cardsUsed || 0));
  const searchesAvoided = n > 0
    ? Math.min(SAVINGS_MODEL.max_searches_avoided_per_lookup, Math.ceil(n / 2))
    : 0;
  const estTokensSaved = searchesAvoided * SAVINGS_MODEL.tokens_per_web_search_loop;
  const estLatencySavedMs = searchesAvoided > 0
    ? Math.max(0, searchesAvoided * SAVINGS_MODEL.ms_per_web_search_loop - Math.max(0, Number(latencyMs || 0)))
    : 0;
  return {
    estimated: true,
    cards_used: n,
    web_searches_run: Math.max(0, Number(webSearchesRun || 0)),
    est_web_searches_avoided: searchesAvoided,
    est_tokens_saved: estTokensSaved,
    est_latency_saved_ms: estLatencySavedMs,
    basis: SAVINGS_MODEL.basis
  };
}

export function ensureSavingsTotals(doc) {
  if (!doc.savings_totals || typeof doc.savings_totals !== "object") {
    doc.savings_totals = {
      landscape_lookups: 0,
      landscape_cards_used: 0,
      local_hits: 0,
      hosted_hits: 0,
      est_web_searches_avoided: 0,
      est_tokens_saved: 0,
      est_latency_saved_ms: 0,
      reviews_with_landscape: 0,
      basis: SAVINGS_MODEL.basis
    };
  }
  return doc.savings_totals;
}

export function accumulateSavingsTotals(doc, { cardsUsed = 0, localHits = 0, hostedHits = 0, savings = null, fromReview = false } = {}) {
  const totals = ensureSavingsTotals(doc);
  totals.landscape_lookups += 1;
  totals.landscape_cards_used += Math.max(0, Number(cardsUsed || 0));
  totals.local_hits += Math.max(0, Number(localHits || 0));
  totals.hosted_hits += Math.max(0, Number(hostedHits || 0));
  if (fromReview && cardsUsed > 0) totals.reviews_with_landscape += 1;
  if (savings) {
    totals.est_web_searches_avoided += Math.max(0, Number(savings.est_web_searches_avoided || 0));
    totals.est_tokens_saved += Math.max(0, Number(savings.est_tokens_saved || 0));
    totals.est_latency_saved_ms += Math.max(0, Number(savings.est_latency_saved_ms || 0));
  }
  totals.basis = SAVINGS_MODEL.basis;
  return totals;
}

function normalizeHostedCard(c) {
  if (!c || typeof c !== "object") return null;
  const firstSource = Array.isArray(c.sources)
    ? c.sources.find((s) => s && (s.quote || s.url)) || c.sources[0] || null
    : null;
  const fact = String(c.canonical_fact || c.text || c.summary || c.rendered || c.title || c.label || "").trim();
  if (!fact) return null;
  const dateMatch = fact.match(/\bverified\s+(\d{4}-\d{2}-\d{2})\b/i);
  return {
    id: String(c.id || c.card_id || ""),
    domain: String(c.cartridge || c.leaf_path || c.domain || "hosted"),
    subject: String(c.subject || c.label || c.category || c.kind || ""),
    title: String(c.title || c.label || ""),
    canonical_fact: fact,
    quote: String(c.quote || firstSource?.quote || (c.text ? fact.slice(0, 240) : "")),
    source_url: String(c.source_url || firstSource?.url || ""),
    observed_date: c.observed_date || c.last_verified || firstSource?.verified_at || c.event_date || (dateMatch ? dateMatch[1] : null),
    source: "hosted_landscape"
  };
}

function callHostedLandscapeSync({ apiUrl, apiKeyEnv, prompt, scopeHints = [], timeoutMs = 2200, env = process.env }) {
  const url = `${apiUrl}/v1/hook`;
  const helper = `
    const cfg = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    (async () => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), cfg.timeoutMs);
      try {
        const headers = { "Content-Type": "application/json" };
        if (cfg.apiKeyEnv && process.env[cfg.apiKeyEnv]) {
          headers["Authorization"] = "Bearer " + process.env[cfg.apiKeyEnv];
        }
        const r = await fetch(cfg.url, {
          method: "POST",
          headers,
          body: JSON.stringify({
            v: 1,
            event: "prompt",
            prompt: cfg.prompt,
            client: "trueground-cli",
            scope_hints: cfg.scopeHints,
            delivery: "inline",
            consent_train: false
          }),
          signal: ctrl.signal
        });
        const text = await r.text();
        process.stdout.write(JSON.stringify({ status: r.status, body: text }));
      } finally {
        clearTimeout(timer);
      }
    })().catch((err) => {
      process.stdout.write(JSON.stringify({ status: 0, error: String(err && err.message || err) }));
    });
  `;
  const res = spawnSync(process.execPath, ["-e", helper], {
    input: JSON.stringify({ url, apiKeyEnv, prompt, scopeHints, timeoutMs }),
    encoding: "utf8",
    timeout: timeoutMs + 1500,
    windowsHide: true,
    env: { ...env }
  });
  if (res.error || !res.stdout) return { status: 0, error: res.error?.message || "spawn_failed" };
  try {
    const parsed = JSON.parse(res.stdout);
    let json = null;
    if (typeof parsed.body === "string" && parsed.body.trim()) {
      try {
        json = JSON.parse(parsed.body);
      } catch {
        json = null;
      }
    }
    return { status: parsed.status || 0, json, error: parsed.error || null };
  } catch {
    return { status: 0, error: "invalid_response" };
  }
}

export function lookupLandscapeEvidence({
  query,
  scopeHints = [],
  config = null,
  evidenceDir = null,
  limit = 6,
  minHits = null,
  requireTitleOrSubject = false,
  timeoutMs = 2200,
  transport = null,
  env = process.env
} = {}) {
  const cleanQuery = String(query || "").trim();
  const start = Date.now();
  if (!cleanQuery) {
    return {
      status: "empty_query",
      cards: [],
      domains: [],
      sources_used: [],
      local_hits: 0,
      hosted_hits: 0,
      elapsed_ms: 0,
      skipped_reason: "empty_query"
    };
  }

  const cards = [];
  const seen = new Set();
  const domains = new Set();
  const sourcesUsed = [];
  let localHits = 0;
  let hostedHits = 0;
  let skippedReason = null;

  const effEvDir = evidenceDir || config?.evidence_dir || null;
  if (effEvDir) {
    try {
      const local = searchLocalEvidence(effEvDir, cleanQuery, { limit, minHits, requireTitleOrSubject });
      for (const d of local.domains || []) domains.add(d);
      for (const m of local.matches || []) {
        const key = m.id || `${m.domain}:${m.canonical_fact.slice(0, 80)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        cards.push({ ...m, source: "local_snapshot" });
        localHits += 1;
      }
      if (localHits > 0) sourcesUsed.push("local_snapshot");
    } catch {
      // Fail open on unreadable local snapshot directory.
    }
  }

  const lcfg = config?.landscape || {};
  if (lcfg.enabled === true && cards.length < limit) {
    const ep = resolveLandscapeEndpoint({
      apiUrl: lcfg.api_url || "https://api.trueground.dev",
      apiKeyEnv: lcfg.api_key_env || null,
      env
    });
    if (!ep.ready) {
      skippedReason = ep.apiKeyEnv ? `missing_${ep.apiKeyEnv}` : "missing_landscape_credentials";
    } else {
      const effTimeout = Number(timeoutMs || lcfg.timeout_ms || 2200);
      const hostedRes = typeof transport === "function"
        ? transport({ apiUrl: ep.apiUrl, apiKeyEnv: ep.apiKeyEnv, prompt: cleanQuery.slice(0, 1200), scopeHints, timeoutMs: effTimeout })
        : callHostedLandscapeSync({ apiUrl: ep.apiUrl, apiKeyEnv: ep.apiKeyEnv, prompt: cleanQuery.slice(0, 1200), scopeHints, timeoutMs: effTimeout, env });
      if (hostedRes && hostedRes.status === 200 && hostedRes.json) {
        const rawCards = Array.isArray(hostedRes.json.cards) ? hostedRes.json.cards : [];
        for (const rc of rawCards) {
          if (cards.length >= limit) break;
          const norm = normalizeHostedCard(rc);
          if (!norm) continue;
          const key = norm.id || `${norm.domain}:${norm.canonical_fact.slice(0, 80)}`;
          if (seen.has(key)) continue;
          seen.add(key);
          if (norm.domain) domains.add(norm.domain);
          cards.push(norm);
          hostedHits += 1;
        }
        if (hostedHits > 0) sourcesUsed.push("hosted_landscape");
      } else if (hostedRes?.status === 402) {
        skippedReason = "hosted_quota_exceeded";
      } else if (hostedRes?.status === 429) {
        skippedReason = "hosted_rate_limited";
      } else if (hostedRes?.status === 401 || hostedRes?.status === 403) {
        skippedReason = "hosted_auth_failed";
      } else {
        skippedReason = hostedRes?.error || `hosted_http_${hostedRes?.status || 0}`;
      }
    }
  }

  const elapsedMs = Date.now() - start;
  return {
    status: cards.length > 0 ? "matched" : (skippedReason ? "skipped" : "no_match"),
    cards: cards.slice(0, limit),
    domains: Array.from(domains).sort(),
    sources_used: sourcesUsed,
    local_hits: localHits,
    hosted_hits: hostedHits,
    elapsed_ms: elapsedMs,
    ...(skippedReason ? { skipped_reason: skippedReason } : {})
  };
}
