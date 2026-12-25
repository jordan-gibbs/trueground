import { TruegroundError, makeId, nowIso } from "./store.mjs";

export const AXIOM_STATUSES = new Set(["active", "contested", "obsolete"]);
export const HYPOTHESIS_STATUSES = new Set(["open", "testing", "confirmed", "falsified", "abandoned"]);
export const DECISION_STATUSES = new Set(["draft", "active", "reconsider", "reaffirmed", "changed", "retired"]);
export const SUPPORT_RULES = new Set(["all_required", "any_sufficient"]);
export const EVIDENCE_ORIGINS = new Set([
  "workspace_observed",
  "test_output",
  "public_primary",
  "public_secondary",
  "owner_statement",
  "builder_claim"
]);

export const VERIFIED_EVIDENCE_ORIGINS = new Set([
  "workspace_observed",
  "test_output",
  "public_primary",
  "public_secondary",
  "owner_statement"
]);

export function normalizeEvidenceList(rawList = [], now = nowIso) {
  const ts = now();
  const out = [];
  const seenFamilies = new Set();
  const seenFingerprints = new Set();
  for (const item of Array.isArray(rawList) ? rawList : []) {
    if (!item || typeof item !== "object") continue;
    const locator = String(item.locator || item.url || item.path || "").trim();
    const quote = String(item.quote || item.excerpt || "").trim();
    if (!locator && !quote) continue;
    const origin = EVIDENCE_ORIGINS.has(item.origin) ? item.origin : "unverified";
    const family = String(item.source_family || deriveSourceFamily(locator, origin)).trim().toLowerCase();
    const fp = `${origin}|${locator.toLowerCase()}|${quote.slice(0, 200).toLowerCase()}`;
    if (seenFingerprints.has(fp)) continue;
    seenFingerprints.add(fp);
    seenFamilies.add(family);
    out.push({
      locator: locator || "unspecified",
      quote: quote.slice(0, 1200),
      origin,
      source_family: family,
      scope: String(item.scope || "project").trim().toLowerCase(),
      observed_at: item.observed_at || ts,
      effective_at: item.effective_at || item.observed_at || ts
    });
  }
  return {
    items: out,
    independent_source_count: seenFamilies.size,
    collapsed_duplicates: Math.max(0, out.length - seenFamilies.size)
  };
}

export function filterSubstantiveEvidence(items = [], targetScope = "project", { allowOwnerStatement = true } = {}) {
  return (Array.isArray(items) ? items : []).filter((e) => {
    if (!e || typeof e !== "object") return false;
    const loc = String(e.locator || "").trim();
    const q = String(e.quote || "").trim();
    if (!loc || loc === "unspecified" || !q) return false;
    if (!VERIFIED_EVIDENCE_ORIGINS.has(e.origin)) return false;
    if (!allowOwnerStatement && e.origin === "owner_statement") return false;
    return isScopeCompatible(e.scope, targetScope);
  });
}

function deriveSourceFamily(locator, origin) {
  const s = String(locator || "").trim();
  if (/^https?:\/\//i.test(s)) {
    try {
      return `host:${new URL(s).hostname.toLowerCase()}`;
    } catch {
      return `url:${s.slice(0, 48).toLowerCase()}`;
    }
  }
  const norm = s.replace(/\\/g, "/");
  const stripped = norm.replace(/#.*$/, "").replace(/:\d+(?:[-,]\d+)*$/, "");
  const filePart = stripped.toLowerCase();
  return filePart ? `file:${filePart}` : `${origin}:unknown`;
}

export function isOlderThanEffective(incomingIso, existingIso) {
  if (!incomingIso || !existingIso) return false;
  const a = Date.parse(incomingIso);
  const b = Date.parse(existingIso);
  if (Number.isNaN(a) || Number.isNaN(b)) return false;
  return a < b;
}

const EXTERNAL_SCOPES = new Set(["competitor", "external_market", "third_party"]);
const LOCAL_SCOPES = new Set(["local_product", "local", "internal", "workspace"]);

export function isScopeCompatible(evidenceScope, targetScope) {
  const e = String(evidenceScope || "project").trim().toLowerCase();
  const t = String(targetScope || "project").trim().toLowerCase();
  if (e === t || e === "global" || e === "project" || t === "global" || t === "project") return true;
  if (EXTERNAL_SCOPES.has(e) && LOCAL_SCOPES.has(t)) return false;
  if (LOCAL_SCOPES.has(e) && EXTERNAL_SCOPES.has(t)) return false;
  return true;
}

export function upsertAxiom(projectDoc, {
  id = null,
  statement,
  subject,
  scope = "project",
  kind = "observed_fact",
  status = "active",
  evidence = [],
  verifiedBy = "reviewer",
  effectiveAt = null,
  now = nowIso
}) {
  const cleanStmt = String(statement || "").trim();
  const cleanSubj = String(subject || "").trim();
  const targetScope = String(scope || "project").trim();
  if (!cleanStmt) throw new TruegroundError("INVALID_INPUT", "Axiom statement is required.", 2);
  if (!cleanSubj) throw new TruegroundError("INVALID_INPUT", "Axiom subject is required.", 2);
  if (!AXIOM_STATUSES.has(status)) throw new TruegroundError("INVALID_INPUT", `Invalid axiom status "${status}".`, 2);

  const ts = now();
  const ev = normalizeEvidenceList(evidence, () => ts);
  const substantiveEv = filterSubstantiveEvidence(ev.items, targetScope);
  const isOwner = verifiedBy === "owner";
  if (!isOwner && substantiveEv.length === 0) {
    throw new TruegroundError(
      "EVIDENCE_REQUIRED",
      `Axiom "${cleanSubj}" requires substantive, scope-compatible, non-builder evidence.`
    );
  }
  const effAt = effectiveAt || (substantiveEv[0]?.effective_at) || (ev.items[0]?.effective_at) || ts;

  const sameSubjectHistory = projectDoc.ontology.axioms.filter(
    (a) => a.subject.toLowerCase() === cleanSubj.toLowerCase() && a.scope.toLowerCase() === targetScope.toLowerCase()
  );
  const newerInHistory = sameSubjectHistory.find((a) => isOlderThanEffective(effAt, a.effective_at));
  if (newerInHistory) {
    return { axiom: newerInHistory, ignored_stale: true, affected_decisions: [] };
  }

  const existing = id
    ? projectDoc.ontology.axioms.find((a) => a.id === id)
    : sameSubjectHistory.find(
        (a) => a.status !== "obsolete" && a.statement.toLowerCase() === cleanStmt.toLowerCase()
      );

  if (existing) {
    if (isOlderThanEffective(effAt, existing.effective_at)) {
      return { axiom: existing, ignored_stale: true, affected_decisions: [] };
    }
    const storedEv = isOwner ? ev.items : substantiveEv;
    existing.statement = cleanStmt;
    existing.kind = kind;
    existing.status = status;
    existing.effective_at = effAt;
    existing.updated_at = ts;
    existing.verified_by = verifiedBy;
    if (storedEv.length > 0) {
      const merged = normalizeEvidenceList([...existing.evidence, ...storedEv], () => ts);
      existing.evidence = merged.items;
      existing.independent_source_count = merged.independent_source_count;
    }
    existing.history.push({ action: "updated", status, statement: cleanStmt, at: ts, by: verifiedBy });
    const affected = status === "obsolete" ? propagatePremiseChange(projectDoc, existing.id, `Axiom "${existing.subject}" became obsolete.`, ts) : [];
    return { axiom: existing, ignored_stale: false, affected_decisions: affected };
  }

  const storedEv = isOwner ? ev.items : substantiveEv;
  const normStored = normalizeEvidenceList(storedEv, () => ts);
  const axiom = {
    id: id || makeId("ax"),
    statement: cleanStmt,
    subject: cleanSubj,
    scope: targetScope,
    kind,
    status,
    evidence: normStored.items,
    independent_source_count: normStored.independent_source_count,
    verified_by: verifiedBy,
    effective_at: effAt,
    created_at: ts,
    updated_at: ts,
    obsolete_reason: null,
    replaced_by: null,
    history: [{ action: "created", status, statement: cleanStmt, at: ts, by: verifiedBy }]
  };
  projectDoc.ontology.axioms.push(axiom);
  return { axiom, ignored_stale: false, affected_decisions: [] };
}

export function retireAxiom(projectDoc, {
  id,
  reason,
  replacementStatement = null,
  evidence = [],
  verifiedBy = "reviewer",
  effectiveAt = null,
  now = nowIso
}) {
  const axiom = projectDoc.ontology.axioms.find((a) => a.id === id);
  if (!axiom) {
    throw new TruegroundError("NOT_FOUND", `Axiom "${id}" not found.`, 2);
  }
  const ts = now();
  const ev = normalizeEvidenceList(evidence, () => ts);
  const substantiveEv = filterSubstantiveEvidence(ev.items, axiom.scope);
  const isOwner = verifiedBy === "owner";
  if (!isOwner && substantiveEv.length === 0) {
    throw new TruegroundError(
      "EVIDENCE_REQUIRED",
      `Retiring axiom "${id}" requires substantive, scope-compatible, non-builder evidence.`
    );
  }
  const effAt = effectiveAt || (substantiveEv[0]?.effective_at) || (ev.items[0]?.effective_at) || ts;
  if (isOlderThanEffective(effAt, axiom.effective_at)) {
    return { axiom, replacement: null, ignored_stale: true, affected_decisions: [] };
  }
  axiom.status = "obsolete";
  axiom.obsolete_reason = String(reason || "Superseded by newer evidence.").trim();
  axiom.effective_at = effAt;
  axiom.updated_at = ts;
  const storedEv = isOwner ? ev.items : substantiveEv;
  if (storedEv.length > 0) {
    const merged = normalizeEvidenceList([...axiom.evidence, ...storedEv], () => ts);
    axiom.evidence = merged.items;
    axiom.independent_source_count = merged.independent_source_count;
  }

  let replacement = null;
  if (replacementStatement && String(replacementStatement).trim()) {
    const rep = upsertAxiom(projectDoc, {
      statement: String(replacementStatement).trim(),
      subject: axiom.subject,
      scope: axiom.scope,
      kind: axiom.kind,
      status: "active",
      evidence: storedEv,
      verifiedBy,
      effectiveAt: effAt,
      now: () => ts
    });
    replacement = rep.axiom;
    axiom.replaced_by = replacement.id;
  }

  axiom.history.push({
    action: "retired_obsolete",
    reason: axiom.obsolete_reason,
    replaced_by: axiom.replaced_by,
    at: ts,
    by: verifiedBy
  });

  const affected = propagatePremiseChange(
    projectDoc,
    axiom.id,
    `Premise "${axiom.subject}" is now obsolete: ${axiom.obsolete_reason}`,
    ts
  );
  return { axiom, replacement, ignored_stale: false, affected_decisions: affected };
}

export function upsertHypothesis(projectDoc, {
  id = null,
  statement,
  subject,
  scope = "project",
  status = "open",
  confirmIf = "",
  falsifyIf = "",
  testCriteria = "",
  evidence = [],
  linkedDecisionIds = [],
  by = "builder",
  now = nowIso
}) {
  const cleanStmt = String(statement || "").trim();
  const cleanSubj = String(subject || "").trim();
  const targetScope = String(scope || "project").trim();
  if (!cleanStmt) throw new TruegroundError("INVALID_INPUT", "Hypothesis statement is required.", 2);
  if (!cleanSubj) throw new TruegroundError("INVALID_INPUT", "Hypothesis subject is required.", 2);
  if (!HYPOTHESIS_STATUSES.has(status)) {
    throw new TruegroundError("INVALID_INPUT", `Invalid hypothesis status "${status}".`, 2);
  }

  const ts = now();
  const ev = normalizeEvidenceList(evidence, () => ts);
  const existing = id
    ? projectDoc.ontology.hypotheses.find((h) => h.id === id)
    : projectDoc.ontology.hypotheses.find(
        (h) => h.subject.toLowerCase() === cleanSubj.toLowerCase() && h.scope.toLowerCase() === targetScope.toLowerCase() && h.status !== "abandoned"
      );

  if (existing) {
    if (by === "builder_mcp" && (existing.status === "confirmed" || existing.status === "falsified")) {
      throw new TruegroundError(
        "OWNER_ONLY_ACTION",
        `Hypothesis "${existing.id}" is already "${existing.status}" and cannot be altered by builder MCP.`
      );
    }

    const substantiveEv = filterSubstantiveEvidence(ev.items, existing.scope);
    if ((status === "confirmed" || status === "falsified") && substantiveEv.length === 0) {
      throw new TruegroundError(
        "EVIDENCE_REQUIRED",
        `Hypothesis "${existing.id}" cannot become "${status}" without substantive, scope-compatible, non-builder evidence.`
      );
    }

    const prevStatus = existing.status;
    if (!existing.confirm_if && confirmIf) existing.confirm_if = String(confirmIf).trim();
    if (!existing.falsify_if && falsifyIf) existing.falsify_if = String(falsifyIf).trim();
    if (!existing.test_criteria && testCriteria) existing.test_criteria = String(testCriteria).trim();
    existing.status = status;
    existing.updated_at = ts;
    existing.last_seen_rev = projectDoc.revision;

    const addEv = status === "confirmed" || status === "falsified"
      ? substantiveEv
      : ev.items.filter((e) => isScopeCompatible(e.scope, existing.scope));
    if (addEv.length > 0) {
      const merged = normalizeEvidenceList([...existing.evidence, ...addEv], () => ts);
      existing.evidence = merged.items;
      existing.independent_source_count = merged.independent_source_count;
    }
    if (Array.isArray(linkedDecisionIds) && linkedDecisionIds.length > 0) {
      existing.linked_decision_ids = Array.from(new Set([...existing.linked_decision_ids, ...linkedDecisionIds]));
    }
    existing.history.push({ action: "updated", from: prevStatus, to: status, at: ts, by });

    let promotedAxiom = null;
    if (status === "confirmed") {
      const prom = upsertAxiom(projectDoc, {
        statement: existing.statement,
        subject: existing.subject,
        scope: existing.scope,
        kind: "verified_hypothesis",
        status: "active",
        evidence: substantiveEv,
        verifiedBy: by,
        now: () => ts
      });
      if (!prom.ignored_stale && prom.axiom && prom.axiom.statement.toLowerCase() === existing.statement.toLowerCase()) {
        promotedAxiom = prom.axiom;
        existing.promoted_axiom_id = promotedAxiom.id;
      }
    }

    let affected = [];
    if (status === "falsified") {
      affected = propagatePremiseChange(projectDoc, existing.id, `Hypothesis "${existing.subject}" was falsified.`, ts);
      if (existing.promoted_axiom_id) {
        const derivedAx = projectDoc.ontology.axioms.find((a) => a.id === existing.promoted_axiom_id && a.status !== "obsolete");
        if (derivedAx) {
          const ret = retireAxiom(projectDoc, {
            id: derivedAx.id,
            reason: `Derived hypothesis "${existing.id}" was falsified.`,
            evidence: substantiveEv,
            verifiedBy: by,
            now: () => ts
          });
          affected = Array.from(new Set([...affected, ...ret.affected_decisions]));
        }
      }
    }
    return { hypothesis: existing, promoted_axiom: promotedAxiom, affected_decisions: affected };
  }

  const substantiveEv = filterSubstantiveEvidence(ev.items, targetScope);
  if ((status === "confirmed" || status === "falsified") && substantiveEv.length === 0) {
    throw new TruegroundError(
      "EVIDENCE_REQUIRED",
      `New hypothesis "${cleanSubj}" cannot start as "${status}" without substantive, scope-compatible, non-builder evidence.`
    );
  }

  const storedEv = status === "confirmed" || status === "falsified"
    ? substantiveEv
    : ev.items.filter((e) => isScopeCompatible(e.scope, targetScope));
  const normScoped = normalizeEvidenceList(storedEv, () => ts);
  const hyp = {
    id: id || makeId("hyp"),
    statement: cleanStmt,
    subject: cleanSubj,
    scope: targetScope,
    status,
    confirm_if: String(confirmIf || "").trim(),
    falsify_if: String(falsifyIf || "").trim(),
    test_criteria: String(testCriteria || "").trim(),
    evidence: normScoped.items,
    independent_source_count: normScoped.independent_source_count,
    linked_decision_ids: Array.isArray(linkedDecisionIds) ? Array.from(new Set(linkedDecisionIds)) : [],
    promoted_axiom_id: null,
    first_seen_rev: projectDoc.revision,
    last_seen_rev: projectDoc.revision,
    created_at: ts,
    updated_at: ts,
    history: [{ action: "registered", status, at: ts, by }]
  };
  projectDoc.ontology.hypotheses.push(hyp);

  let promotedAxiom = null;
  if (status === "confirmed") {
    const prom = upsertAxiom(projectDoc, {
      statement: hyp.statement,
      subject: hyp.subject,
      scope: hyp.scope,
      kind: "verified_hypothesis",
      status: "active",
      evidence: substantiveEv,
      verifiedBy: by,
      now: () => ts
    });
    if (!prom.ignored_stale && prom.axiom && prom.axiom.statement.toLowerCase() === hyp.statement.toLowerCase()) {
      promotedAxiom = prom.axiom;
      hyp.promoted_axiom_id = promotedAxiom.id;
    }
  }
  return { hypothesis: hyp, promoted_axiom: promotedAxiom, affected_decisions: [] };
}

export function recordLivingDecision(projectDoc, {
  id = null,
  title,
  goal,
  choice,
  alternatives = [],
  premiseIds = [],
  supportRule = "all_required",
  wouldReconsiderIf,
  nextCheck = "",
  watch = null,
  status = "active",
  ownerApproved = true,
  now = nowIso
}) {
  const cleanTitle = String(title || "").trim();
  const cleanGoal = String(goal || "").trim();
  const cleanChoice = String(choice || "").trim();
  if (!cleanTitle || !cleanGoal || !cleanChoice) {
    throw new TruegroundError("INVALID_INPUT", "Decision requires title, goal, and choice.", 2);
  }
  if (!DECISION_STATUSES.has(status)) {
    throw new TruegroundError("INVALID_INPUT", `Invalid decision status "${status}".`, 2);
  }
  if (!SUPPORT_RULES.has(supportRule)) {
    throw new TruegroundError("INVALID_INPUT", `Invalid support_rule "${supportRule}".`, 2);
  }
  const effectiveStatus = ownerApproved ? status : "draft";
  const ts = now();
  const cleanPremises = Array.isArray(premiseIds) ? Array.from(new Set(premiseIds.map((p) => String(p).trim()).filter(Boolean))) : [];
  const watchObj = watch && typeof watch === "object"
    ? {
        topic: String(watch.topic || "").trim(),
        subject: String(watch.subject || cleanTitle).trim(),
        queries: Array.isArray(watch.queries) ? watch.queries.map((q) => String(q).trim()).filter(Boolean) : [],
        match_terms: Array.isArray(watch.match_terms) ? watch.match_terms.map((t) => String(t).trim()).filter(Boolean) : [],
        scope_must_match: Array.isArray(watch.scope_must_match) ? watch.scope_must_match.map((t) => String(t).trim()).filter(Boolean) : [],
        exclude_terms: Array.isArray(watch.exclude_terms) ? watch.exclude_terms.map((t) => String(t).trim()).filter(Boolean) : [],
        seen_evidence_keys: ownerApproved && Array.isArray(watch.seen_evidence_keys) ? watch.seen_evidence_keys : [],
        last_checked_at: ownerApproved ? (watch.last_checked_at || null) : null
      }
    : null;

  const existing = id ? projectDoc.ontology.decisions.find((d) => d.id === id) : null;
  if (existing) {
    if (!ownerApproved && (existing.owner_approved || existing.status !== "draft")) {
      throw new TruegroundError(
        "OWNER_ONLY_ACTION",
        `Decision "${existing.id}" is owner-approved (${existing.status}) and cannot be modified by builder MCP. Omit id to propose a new draft amendment.`,
        2
      );
    }
    existing.title = cleanTitle;
    existing.goal = cleanGoal;
    existing.choice = cleanChoice;
    existing.alternatives = Array.isArray(alternatives) ? alternatives : existing.alternatives;
    existing.premise_ids = cleanPremises.length > 0 ? cleanPremises : existing.premise_ids;
    existing.support_rule = supportRule;
    existing.would_reconsider_if = String(wouldReconsiderIf || existing.would_reconsider_if || "").trim();
    existing.next_check = String(nextCheck || existing.next_check || "").trim();
    if (watchObj) {
      watchObj.seen_evidence_keys = Array.from(
        new Set([...(existing.watch?.seen_evidence_keys || []), ...watchObj.seen_evidence_keys])
      );
      watchObj.last_checked_at = existing.watch?.last_checked_at || watchObj.last_checked_at;
      existing.watch = watchObj;
    }
    existing.status = effectiveStatus;
    if (ownerApproved && effectiveStatus !== "draft") {
      existing.owner_approved = true;
      if (!existing.approved_at) existing.approved_at = ts;
    }
    existing.updated_at = ts;
    existing.history.push({ action: "updated", status: effectiveStatus, at: ts });
    return existing;
  }

  const dec = {
    id: id || makeId("dec"),
    title: cleanTitle,
    goal: cleanGoal,
    choice: cleanChoice,
    alternatives: Array.isArray(alternatives) ? alternatives : [],
    premise_ids: cleanPremises,
    support_rule: supportRule,
    would_reconsider_if: String(wouldReconsiderIf || "").trim(),
    next_check: String(nextCheck || "").trim(),
    watch: watchObj,
    status: effectiveStatus,
    owner_approved: Boolean(ownerApproved && effectiveStatus !== "draft"),
    approved_at: ownerApproved && effectiveStatus !== "draft" ? ts : null,
    reconsider_reasons: [],
    created_at: ts,
    updated_at: ts,
    history: [{ action: "recorded", status: effectiveStatus, at: ts }]
  };
  projectDoc.ontology.decisions.push(dec);
  return dec;
}

export function propagatePremiseChange(projectDoc, brokenPremiseId, reason, ts = nowIso()) {
  const affected = [];
  const premiseHealthy = (pid) => {
    const ax = projectDoc.ontology.axioms.find((a) => a.id === pid);
    if (ax) return ax.status === "active";
    const hyp = projectDoc.ontology.hypotheses.find((h) => h.id === pid);
    if (hyp) return hyp.status === "confirmed";
    return false;
  };

  for (const dec of projectDoc.ontology.decisions) {
    if (dec.owner_approved === false || dec.status === "draft") continue;
    if (dec.status !== "active" && dec.status !== "reaffirmed" && dec.status !== "reconsider") continue;
    if (!Array.isArray(dec.premise_ids) || !dec.premise_ids.includes(brokenPremiseId)) continue;

    const remainingHealthy = dec.premise_ids.filter((pid) => premiseHealthy(pid));
    const shouldReopen =
      dec.support_rule === "any_sufficient" ? remainingHealthy.length === 0 : true;

    if (!shouldReopen) {
      dec.history.push({
        action: "premise_broken_still_supported",
        premise_id: brokenPremiseId,
        remaining_healthy: remainingHealthy,
        at: ts
      });
      continue;
    }

    dec.status = "reconsider";
    dec.updated_at = ts;
    const dedupKey = `${dec.id}:${brokenPremiseId}`;
    if (!dec.reconsider_reasons.some((r) => r.key === dedupKey)) {
      dec.reconsider_reasons.push({ key: dedupKey, premise_id: brokenPremiseId, reason, at: ts });
    }
    dec.history.push({ action: "reopened_by_premise", premise_id: brokenPremiseId, reason, at: ts });
    affected.push(dec.id);

    const existingAlert = projectDoc.inbox.find(
      (i) => i.status === "open" && i.kind === "decision_watch" && i.dedup_key === dedupKey
    );
    if (!existingAlert) {
      projectDoc.inbox.push({
        id: makeId("inb"),
        kind: "decision_watch",
        dedup_key: dedupKey,
        status: "open",
        decision_id: dec.id,
        title: `Reconsider decision: ${dec.title}`,
        summary: reason,
        next_check: dec.next_check || dec.would_reconsider_if,
        created_at: ts
      });
    }
  }
  return affected;
}

export function mergeScopedChecks(projectDoc, updates = [], {
  revision,
  verifierConfirmedIds = null,
  requireVerifierForPass = true,
  now = nowIso
} = {}) {
  const ts = now();
  const confirmedSet = Array.isArray(verifierConfirmedIds) ? new Set(verifierConfirmedIds) : null;
  const byId = new Map((projectDoc.checks || []).map((c) => [c.check_id, c]));

  for (const upd of Array.isArray(updates) ? updates : []) {
    if (!upd || !upd.check_id) continue;
    const cid = String(upd.check_id).trim();
    const existing = byId.get(cid);
    const nextStatus = ["passed", "failed", "unknown", "waiting_on_owner", "superseded"].includes(upd.status) ? upd.status : "unknown";
    const evNorm = normalizeEvidenceList(Array.isArray(upd.evidence) ? upd.evidence : [], () => ts);
    const evList = evNorm.items;

    if (!existing) {
      const hasSubEv = filterSubstantiveEvidence(evList, "project").length > 0;
      const initialStatus = nextStatus === "failed" && !hasSubEv ? "unknown" : nextStatus;
      byId.set(cid, {
        check_id: cid,
        applies_to: String(upd.applies_to || "").trim(),
        criterion: String(upd.criterion || "").trim(),
        status: initialStatus,
        ever_failed: initialStatus === "failed",
        observed: String(upd.observed || "").trim(),
        evidence: evList,
        rejected_attempts: [],
        first_seen_rev: revision,
        last_seen_rev: revision,
        updated_at: ts
      });
      continue;
    }

    const clearingTransition = existing.status === "failed" && (nextStatus === "passed" || nextStatus === "waiting_on_owner" || nextStatus === "superseded");
    if (clearingTransition) {
      const hasEvidence = filterSubstantiveEvidence(evList, "project").length > 0;
      const confirmedOk = !requireVerifierForPass || (confirmedSet !== null && confirmedSet.has(cid));
      const normArtifact = (s) => String(s || "").trim().replace(/\\/g, "/").toLowerCase();
      const incomingApplies = normArtifact(upd.applies_to);
      const existingApplies = normArtifact(existing.applies_to);
      const artifactMatch = nextStatus !== "passed" || !existingApplies || !incomingApplies || incomingApplies === existingApplies;
      if (!hasEvidence || !confirmedOk || !artifactMatch) {
        if (!Array.isArray(existing.rejected_attempts)) existing.rejected_attempts = [];
        existing.rejected_attempts.push({
          revision,
          at: ts,
          reason: !artifactMatch
            ? "artifact_mismatch"
            : !hasEvidence
              ? "missing_substantive_evidence"
              : "missing_verifier_confirmation",
          observed: String(upd.observed || "").trim()
        });
        existing.last_seen_rev = revision;
        existing.updated_at = ts;
        continue;
      }
    } else if (existing.status === "failed" && nextStatus === "unknown") {
      existing.last_seen_rev = revision;
      existing.updated_at = ts;
      continue;
    } else if (nextStatus === "failed" && existing.status !== "failed") {
      const hasSubEv = filterSubstantiveEvidence(evList, "project").length > 0;
      if (!hasSubEv) {
        existing.last_seen_rev = revision;
        existing.updated_at = ts;
        continue;
      }
    }

    existing.status = nextStatus;
    if (nextStatus === "failed") existing.ever_failed = true;
    if (upd.applies_to && !existing.applies_to) existing.applies_to = String(upd.applies_to).trim();
    if (upd.criterion && !existing.criterion) existing.criterion = String(upd.criterion).trim();
    if (upd.observed) existing.observed = String(upd.observed).trim();
    if (evList.length > 0) existing.evidence = evList;
    existing.last_seen_rev = revision;
    existing.updated_at = ts;
  }

  projectDoc.checks = Array.from(byId.values());
  return projectDoc.checks;
}

function extractQueryTokens(query) {
  const stop = new Set([
    "the", "and", "for", "that", "with", "this", "from", "are", "was", "were", "have", "has",
    "not", "but", "you", "your", "our", "can", "will", "all", "any", "its", "into", "about",
    "after", "before", "when", "what", "which", "where", "there", "their", "they", "them",
    "then", "than", "only", "also", "just", "more", "most", "some", "such", "been", "would",
    "could", "should", "does", "did", "done", "make", "made", "use", "used", "using", "run",
    "file", "files", "code", "test", "tests", "pass", "passed", "check", "checks", "turn"
  ]);
  const raw = String(query || "").toLowerCase().match(/[a-z0-9][a-z0-9._/-]{2,}/g) || [];
  return Array.from(new Set(raw.filter((t) => !stop.has(t)))).slice(0, 60);
}

function selectCappedItems(items, { query = "", limit = 25, textOf, priorityOf = () => 0 } = {}) {
  if (!Array.isArray(items) || items.length <= limit) {
    return { selected: Array.isArray(items) ? items : [], omitted: 0 };
  }
  const qTokens = extractQueryTokens(query);
  const scored = items.map((item, idx) => {
    const hay = String(textOf(item) || "").toLowerCase();
    let hits = 0;
    for (const tok of qTokens) {
      if (hay.includes(tok)) hits += 1;
    }
    return { item, idx, priority: priorityOf(item), hits };
  });
  const keepRecentCount = Math.min(Math.ceil(limit * 0.4), items.length);
  const recentSet = new Set(items.slice(-keepRecentCount));
  const picked = new Set();
  const ranked = [...scored].sort((a, b) => (b.priority - a.priority) || (b.hits - a.hits) || (b.idx - a.idx));
  for (const r of ranked) {
    if (picked.size >= limit) break;
    if (r.priority > 0 || r.hits > 0) picked.add(r.item);
  }
  for (let i = items.length - 1; i >= 0 && picked.size < limit; i -= 1) {
    if (recentSet.has(items[i])) picked.add(items[i]);
  }
  for (let i = items.length - 1; i >= 0 && picked.size < limit; i -= 1) {
    picked.add(items[i]);
  }
  const selected = items.filter((x) => picked.has(x));
  return { selected, omitted: Math.max(0, items.length - selected.length) };
}

export function buildBlindContext(projectDoc, { query = "", maxAxioms = 25 } = {}) {
  const activeAxioms = (projectDoc.ontology?.axioms || []).filter((a) => a.status === "active");
  const { selected: cappedAxioms, omitted: axiomsOmitted } = selectCappedItems(activeAxioms, {
    query,
    limit: maxAxioms,
    textOf: (a) => `${a.subject || ""} ${a.statement || ""}`
  });
  return {
    active_purposes: projectDoc.intent?.active_purposes || [],
    scoped_exceptions: projectDoc.intent?.scoped_exceptions || [],
    revoked_purposes: projectDoc.intent?.revoked_purposes || [],
    active_axioms: cappedAxioms.map((a) => ({
      id: a.id,
      subject: a.subject,
      scope: a.scope,
      statement: a.statement,
      independent_sources: a.independent_source_count,
      effective_at: a.effective_at
    })),
    ...(axiomsOmitted > 0 ? { active_axioms_omitted_count: axiomsOmitted } : {})
  };
}

export function buildCompactOntologyContext(
  projectDoc,
  { query = "", maxAxioms = 25, maxHypotheses = 12, maxDecisions = 12 } = {}
) {
  const activeAxioms = (projectDoc.ontology?.axioms || []).filter((a) => a.status === "active");
  const { selected: cappedAxioms, omitted: axiomsOmitted } = selectCappedItems(activeAxioms, {
    query,
    limit: maxAxioms,
    textOf: (a) => `${a.subject || ""} ${a.statement || ""}`
  });
  const obsoleteAxioms = (projectDoc.ontology?.axioms || []).filter((a) => a.status === "obsolete").slice(-10);
  const allHypotheses = (projectDoc.ontology?.hypotheses || []).filter((h) => h.status !== "abandoned");
  const { selected: hypotheses, omitted: hypothesesOmitted } = selectCappedItems(allHypotheses, {
    query,
    limit: maxHypotheses,
    textOf: (h) => `${h.subject || ""} ${h.statement || ""}`,
    priorityOf: (h) => (h.status === "unverified" ? 2 : 0)
  });
  const allDecisions = (projectDoc.ontology?.decisions || []).filter((d) => d.status !== "retired");
  const { selected: decisions } = selectCappedItems(allDecisions, {
    query,
    limit: maxDecisions,
    textOf: (d) => `${d.title || ""} ${d.choice || ""}`,
    priorityOf: (d) => (d.status === "reconsider" ? 3 : d.status === "draft" ? 1 : 0)
  });
  const openChecks = (projectDoc.checks || []).filter((c) => c.status === "failed" || c.status === "unknown");
  const ownerWaitingChecks = (projectDoc.checks || []).filter((c) => c.status === "waiting_on_owner");
  const openInbox = (projectDoc.inbox || []).filter((i) => i.status === "open");

  return {
    active_purposes: projectDoc.intent?.active_purposes || [],
    scoped_exceptions: projectDoc.intent?.scoped_exceptions || [],
    revoked_purposes: projectDoc.intent?.revoked_purposes || [],
    active_axioms: cappedAxioms.map((a) => ({
      id: a.id,
      subject: a.subject,
      scope: a.scope,
      statement: a.statement,
      independent_sources: a.independent_source_count,
      effective_at: a.effective_at
    })),
    ...(axiomsOmitted > 0 ? { active_axioms_omitted_count: axiomsOmitted } : {}),
    obsolete_premises: obsoleteAxioms.map((a) => ({
      id: a.id,
      subject: a.subject,
      old_statement: a.statement,
      obsolete_reason: a.obsolete_reason,
      replaced_by: a.replaced_by
    })),
    hypotheses: hypotheses.map((h) => ({
      id: h.id,
      subject: h.subject,
      scope: h.scope,
      status: h.status,
      statement: h.statement,
      confirm_if: h.confirm_if,
      falsify_if: h.falsify_if,
      test_criteria: h.test_criteria
    })),
    ...(hypothesesOmitted > 0 ? { hypotheses_omitted_count: hypothesesOmitted } : {}),
    living_decisions: decisions.map((d) => ({
      id: d.id,
      title: d.title,
      status: d.status,
      choice: d.choice,
      premise_ids: d.premise_ids,
      support_rule: d.support_rule,
      would_reconsider_if: d.would_reconsider_if
    })),
    outstanding_checks: openChecks.map((c) => ({
      check_id: c.check_id,
      status: c.status,
      applies_to: c.applies_to,
      criterion: c.criterion,
      observed: c.observed
    })),
    waiting_on_owner_checks: ownerWaitingChecks.map((c) => ({
      check_id: c.check_id,
      applies_to: c.applies_to,
      observed: c.observed
    })),
    open_inbox: openInbox.map((i) => ({
      id: i.id,
      kind: i.kind,
      title: i.title,
      summary: i.summary
    })),
    recent_reviews: (projectDoc.reviews || []).slice(-4).map((r) => ({
      revision: r.revision,
      at: r.timestamp,
      verdict: r.verdict,
      route: r.route,
      summary: String(r.summary || r.route_reason || "").slice(0, 260)
    })),
    research_notes: (projectDoc.research_notes || []).slice(-12).map((n) => ({
      slug: n.slug,
      title: n.title,
      topic: n.topic,
      summary: n.summary,
      path: n.path,
      updated_at: n.updated_at
    }))
  };
}
