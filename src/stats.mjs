import path from "node:path";
import { redactSensitiveText } from "./hooks.mjs";
import { listProjects, loadProject } from "./store.mjs";

export function sanitizeShareText(text, maxLen = 180) {
  let out = redactSensitiveText(String(text || "")).text;
  // Strip file:// URIs and local absolute paths (Windows drive paths & Unix home paths) without mangling http(s):// URLs.
  out = out.replace(/file:\/\/\/[^\s"'`)\],;]+/gi, (m) => {
    const cleaned = m.replace(/^file:\/\/\//i, "").replace(/\\/g, "/");
    const parts = cleaned.split("/").filter(Boolean);
    return parts.length >= 2 ? parts.slice(-2).join("/") : path.basename(cleaned);
  });
  out = out.replace(/(?<![A-Za-z0-9_])[A-Za-z]:[\\/][^\s"'`)\],;]+/g, (m) => {
    const cleaned = m.replace(/\\/g, "/");
    const parts = cleaned.split("/").filter(Boolean);
    return parts.length >= 2 ? parts.slice(-2).join("/") : path.basename(cleaned);
  });
  out = out.replace(/\/(?:Users|home)\/[^/\s"'`)\],;]+\/[^\s"'`)\],;]+/g, (m) => {
    const parts = m.split("/").filter(Boolean);
    return parts.length >= 2 ? parts.slice(-2).join("/") : path.basename(m);
  });
  out = out.replace(/\s+/g, " ").trim();
  if (out.length > maxLen) return `${out.slice(0, maxLen - 3).trimEnd()}...`;
  return out;
}

function median(values) {
  if (!values || values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

export function computeStats(stateDir, { projectId = null, days = null, nowMs = Date.now() } = {}) {
  const cutoffMs = Number.isFinite(Number(days)) && Number(days) > 0 ? nowMs - Number(days) * 86_400_000 : null;
  const docs = [];
  if (projectId) {
    const one = loadProject(stateDir, projectId);
    if (one) docs.push(one);
  } else {
    for (const meta of listProjects(stateDir)) {
      const doc = loadProject(stateDir, meta.project_id);
      if (doc) docs.push(doc);
    }
  }

  let totalReviews = 0;
  let verifiedCatches = 0;
  let verifierMissedCatches = 0;
  let verifiedPartialNotes = 0;
  let falseAlarmsRetracted = 0;
  let priorAlertsRetracted = 0;
  let cleanSilent = 0;
  let minorNitsUnblocked = 0;
  let deferredOrSuppressed = 0;
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  let providerCostUsd = 0;
  let landscapeCards = 0;
  let estTokensSaved = 0;
  let estWebSearchesAvoided = 0;
  let triageTurns = 0;
  let triageSkipped = 0;
  let triageForwarded = 0;
  let triageWebOverrides = 0;
  let p2WebReviews = 0;
  let p2WebSearches = 0;
  let p3WebReviews = 0;
  let p3WebSearches = 0;
  let anyWebReviews = 0;
  let p2CitedPublic = 0;
  let p3CitedPublic = 0;
  let anyCitedPublic = 0;
  let anyCitedOnWebReviews = 0;
  const latencies = [];
  const isPublicUrlEv = (e) =>
    Boolean(
      e &&
        (/^https?:\/\//i.test(String(e.locator || "")) ||
          e.origin === "public_primary" ||
          e.origin === "public_secondary")
    );
  const byCategory = {};
  const catches = [];
  const activeProjects = new Set();

  for (const doc of docs) {
    if (doc.triage_totals && typeof doc.triage_totals === "object") {
      triageTurns += Number(doc.triage_totals.turns_triaged || 0);
      triageSkipped += Number(doc.triage_totals.skipped || 0);
      triageForwarded += Number(doc.triage_totals.forwarded || 0);
      triageWebOverrides += Number(doc.triage_totals.web_overrides || 0);
    }
    for (const r of doc.reviews || []) {
      if (cutoffMs !== null) {
        const tsMs = Date.parse(r.timestamp || "");
        if (!Number.isFinite(tsMs) || tsMs < cutoffMs) continue;
      }
      totalReviews += 1;
      activeProjects.add(doc.project_id);

      const route = String(r.route || "");
      const isVerifiedCatch = route === "nudge_issued";
      const isVerifierMissed = Boolean(r.verifier_missed_substantiated) && !isVerifiedCatch;
      if (isVerifiedCatch) {
        verifiedCatches += 1;
        const cat = String(r.objection?.category || "other").trim() || "other";
        byCategory[cat] = (byCategory[cat] || 0) + 1;
        catches.push({
          project_id: doc.project_id,
          revision: r.revision,
          timestamp: r.timestamp || "",
          category: cat,
          anchor: sanitizeShareText(r.objection?.anchor || "", 80),
          summary: sanitizeShareText(r.objection?.reason || r.route_reason || r.summary || "", 170)
        });
      } else if (isVerifierMissed) {
        verifierMissedCatches += 1;
        catches.push({
          project_id: doc.project_id,
          revision: r.revision,
          timestamp: r.timestamp || "",
          category: "verifier_missed",
          anchor: "",
          summary: sanitizeShareText(r.verifier_result?.missed_reason || r.route_reason || "", 170)
        });
      } else if (
        Boolean(r.partial_correction?.text) ||
        (r.verdict === "challenge" &&
          route === "open_question" &&
          r.verifier_result?.relation === "partial" &&
          Array.isArray(r.verifier_result?.verified_evidence) &&
          r.verifier_result.verified_evidence.length > 0)
      ) {
        verifiedPartialNotes += 1;
      } else if (route === "retracted_by_verifier") {
        falseAlarmsRetracted += 1;
      } else if (route === "retracted_by_reviewer") {
        priorAlertsRetracted += 1;
      } else if (route === "closed_silent") {
        cleanSilent += 1;
      } else if (route === "audit_only") {
        minorNitsUnblocked += 1;
      } else if (
        route === "deferred_exploring" ||
        route === "suppressed_by_owner_intent" ||
        route === "withheld_scope_mismatch"
      ) {
        deferredOrSuppressed += 1;
      }

      if (Number(r.elapsed_ms) > 0) latencies.push(Number(r.elapsed_ms));
      const t = r.token_usage?.totals;
      if (t) {
        inputTokens += Number(t.input_tokens || 0);
        cachedInputTokens += Number(t.cached_input_tokens || 0);
        outputTokens += Number(t.output_tokens || 0);
        providerCostUsd += Number(t.provider_cost_usd || 0);
      }
      if (r.landscape && Number(r.landscape.cards_used || 0) > 0) {
        landscapeCards += Number(r.landscape.cards_used || 0);
        estTokensSaved += Number(r.landscape.savings?.est_tokens_saved || 0);
        estWebSearchesAvoided += Number(r.landscape.savings?.est_web_searches_avoided || 0);
      }

      const p2Ws = Array.isArray(r.investigation_trace?.web_searches) ? r.investigation_trace.web_searches.length : 0;
      const p3Ws = Array.isArray(r.verifier_trace?.web_searches) ? r.verifier_trace.web_searches.length : 0;
      const hasP2Web = p2Ws > 0;
      const hasP3Web = p3Ws > 0;
      const hasAnyWeb = hasP2Web || hasP3Web;
      if (hasP2Web) {
        p2WebReviews += 1;
        p2WebSearches += p2Ws;
      }
      if (hasP3Web) {
        p3WebReviews += 1;
        p3WebSearches += p3Ws;
      }
      if (hasAnyWeb) anyWebReviews += 1;

      const hasP2Pub = Array.isArray(r.objection?.evidence) && r.objection.evidence.some(isPublicUrlEv);
      const p3AllEv = [
        ...(Array.isArray(r.verifier_result?.verified_evidence) ? r.verifier_result.verified_evidence : []),
        ...(Array.isArray(r.verifier_result?.counter_evidence) ? r.verifier_result.counter_evidence : [])
      ];
      const hasP3Pub = p3AllEv.some(isPublicUrlEv);
      if (hasP2Pub) p2CitedPublic += 1;
      if (hasP3Pub) p3CitedPublic += 1;
      if (hasP2Pub || hasP3Pub) {
        anyCitedPublic += 1;
        if (hasAnyWeb) anyCitedOnWebReviews += 1;
      }
    }
  }

  catches.sort((a, b) => String(b.timestamp || "").localeCompare(String(a.timestamp || "")));
  const totalBlocked = verifiedCatches + verifierMissedCatches;
  const blockRatePct = totalReviews > 0 ? Math.round((totalBlocked / totalReviews) * 1000) / 10 : 0;
  const cacheHitPct = inputTokens > 0 ? Math.round((cachedInputTokens / inputTokens) * 1000) / 10 : 0;
  const meanLatencyMs = latencies.length > 0 ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length) : 0;
  const sortedCategories = Object.entries(byCategory).sort((a, b) => b[1] - a[1]);

  return {
    scope: projectId || "all",
    days: cutoffMs !== null ? Number(days) : null,
    projects_count: activeProjects.size,
    total_reviews: totalReviews,
    verified_catches: verifiedCatches,
    verifier_missed_catches: verifierMissedCatches,
    total_blocked: totalBlocked,
    block_rate_pct: blockRatePct,
    verified_partial_notes: verifiedPartialNotes,
    false_alarms_retracted: falseAlarmsRetracted,
    prior_alerts_retracted: priorAlertsRetracted,
    clean_silent: cleanSilent,
    minor_nits_unblocked: minorNitsUnblocked,
    deferred_or_suppressed: deferredOrSuppressed,
    by_category: Object.fromEntries(sortedCategories),
    latency: {
      median_ms: median(latencies),
      mean_ms: meanLatencyMs
    },
    tokens: {
      input_tokens: inputTokens,
      cached_input_tokens: cachedInputTokens,
      cache_hit_pct: cacheHitPct,
      output_tokens: outputTokens,
      provider_cost_usd: Math.round(providerCostUsd * 1_000_000) / 1_000_000
    },
    landscape_savings: {
      cards_used: landscapeCards,
      est_tokens_saved: estTokensSaved,
      est_web_searches_avoided: estWebSearchesAvoided
    },
    triage: {
      turns_triaged: triageTurns,
      skipped: triageSkipped,
      forwarded: triageForwarded,
      web_overrides: triageWebOverrides
    },
    web_verification: {
      pass2_web_reviews: p2WebReviews,
      pass2_web_searches: p2WebSearches,
      pass3_web_reviews: p3WebReviews,
      pass3_web_searches: p3WebSearches,
      any_web_reviews: anyWebReviews,
      pass2_cited_public_urls: p2CitedPublic,
      pass3_cited_public_urls: p3CitedPublic,
      any_cited_public_urls: anyCitedPublic,
      cited_public_on_web_reviews_pct: anyWebReviews > 0 ? Math.round((anyCitedOnWebReviews / anyWebReviews) * 1000) / 10 : null
    },
    recent_catches: catches.slice(0, 3)
  };
}

export function formatStatsCard(stats) {
  if (!stats || stats.total_reviews === 0) {
    const scopeLabel = stats?.scope === "all" ? "any project" : stats?.scope;
    const windowNote = stats?.days ? ` in the last ${stats.days} day(s)` : "";
    return `No Trueground reviews recorded for ${scopeLabel}${windowNote}.`;
  }
  const scopeLabel =
    stats.scope === "all"
      ? `all ${stats.projects_count} project${stats.projects_count === 1 ? "" : "s"}`
      : stats.scope;
  const windowLabel = stats.days ? `, last ${stats.days}d` : "";
  const catSummary = Object.entries(stats.by_category || {})
    .slice(0, 4)
    .map(([k, v]) => `${k} (${v})`)
    .join(", ");
  const medSec = stats.latency.median_ms > 0 ? `${(stats.latency.median_ms / 1000).toFixed(1)}s median` : "n/a";
  const lines = [
    `Trueground Stats (${scopeLabel}, ${stats.total_reviews} reviews${windowLabel})`,
    "------------------------------------------------------------",
    `Verified catches blocked:     ${stats.total_blocked} (${stats.block_rate_pct}% of reviews)`,
    `Verified partial notes:       ${stats.verified_partial_notes} (non-blocking)`,
    `False alarms self-retracted:  ${stats.false_alarms_retracted} (caught by Pass 3 verifier)`,
    `Minor nits kept silent:       ${stats.minor_nits_unblocked} (unblocked)`,
    `Clean silent turns:           ${stats.clean_silent}`
  ];
  if (catSummary) {
    lines.push(`Top catch types:              ${catSummary}`);
  }
  lines.push(`Review speed & caching:       ${medSec} | ${stats.tokens.cache_hit_pct}% cached input`);
  if (stats.triage && stats.triage.turns_triaged > 0) {
    const skipPct = Math.round((stats.triage.skipped / stats.triage.turns_triaged) * 1000) / 10;
    lines.push(
      `Pass 0 risk triage:           ${stats.triage.skipped}/${stats.triage.turns_triaged} skipped (${skipPct}%), ${stats.triage.web_overrides} web-check override(s)`
    );
  }
  if (stats.web_verification && (stats.web_verification.any_web_reviews > 0 || stats.web_verification.any_cited_public_urls > 0)) {
    const wv = stats.web_verification;
    lines.push(
      `Web verification:             ${wv.any_web_reviews}/${stats.total_reviews} ran web (P2:${wv.pass2_web_searches}, P3:${wv.pass3_web_searches}) | ${wv.any_cited_public_urls} cited public URLs`
    );
  }
  if (stats.landscape_savings.cards_used > 0) {
    lines.push(
      `Est. landscape savings:       ${stats.landscape_savings.cards_used} cards | ~${stats.landscape_savings.est_tokens_saved.toLocaleString()} tokens & ${stats.landscape_savings.est_web_searches_avoided} web searches saved`
    );
  }
  if (stats.recent_catches.length > 0) {
    const top = stats.recent_catches[0];
    lines.push("");
    lines.push("Most recent verified catch (anonymized):");
    lines.push(`  [${top.category}] ${top.summary}`);
  }
  lines.push("------------------------------------------------------------");
  lines.push("Copyable receipt: trueground stats --share");
  return lines.join("\n");
}

export function formatStatsShare(stats) {
  if (!stats || stats.total_reviews === 0) {
    return "No Trueground reviews recorded yet.";
  }
  const windowLabel = stats.days ? ` (last ${stats.days}d)` : "";
  const parts = [
    `${stats.total_blocked} verified catches blocked`,
    `${stats.verified_partial_notes} partial catches`,
    `${stats.false_alarms_retracted} false alarms self-retracted by Pass 3`,
    `${stats.minor_nits_unblocked} minor nits kept silent`
  ];
  const lines = [
    `Trueground receipt${windowLabel} across ${stats.total_reviews} reviews:`,
    `- ${parts.join(" | ")}`
  ];
  if (stats.triage && stats.triage.turns_triaged > 0) {
    const skipPct = Math.round((stats.triage.skipped / stats.triage.turns_triaged) * 1000) / 10;
    lines.push(
      `Pass 0 risk triage:           ${stats.triage.skipped}/${stats.triage.turns_triaged} skipped (${skipPct}%), ${stats.triage.web_overrides} web-check override(s)`
    );
  }
  if (stats.web_verification && (stats.web_verification.any_web_reviews > 0 || stats.web_verification.any_cited_public_urls > 0)) {
    const wv = stats.web_verification;
    lines.push(
      `Web verification:             ${wv.any_web_reviews}/${stats.total_reviews} ran web (P2:${wv.pass2_web_searches}, P3:${wv.pass3_web_searches}) | ${wv.any_cited_public_urls} cited public URLs`
    );
  }
  if (stats.landscape_savings.cards_used > 0) {
    lines.push(
      `- Est. ~${stats.landscape_savings.est_tokens_saved.toLocaleString()} tokens & ${stats.landscape_savings.est_web_searches_avoided} web searches saved via ${stats.landscape_savings.cards_used} verified landscape cards`
    );
  }
  if (stats.recent_catches.length > 0) {
    const top = stats.recent_catches[0];
    lines.push(`- Latest catch [${top.category}]: ${top.summary}`);
  }
  lines.push("MIT open source: https://github.com/jordan-gibbs/trueground");
  return lines.join("\n");
}
