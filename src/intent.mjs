import { TruegroundError, makeId, nowIso } from "./store.mjs";

export const INTENT_OPERATIONS = new Set([
  "establish",
  "add_purpose",
  "pivot",
  "temp_exception",
  "end_exception",
  "revoke_exception",
  "revoke_purpose",
  "hypothetical",
  "scoped_decision",
  "attribution_correction"
]);

export const PURPOSE_KINDS = new Set([
  "solve_quickly",
  "learn_by_building",
  "have_fun",
  "explore",
  "research",
  "distribute_freely",
  "sell",
  "custom"
]);

export function resolveIntentState(events = []) {
  const activeMap = new Map();
  const exceptionsMap = new Map();
  const hypotheticals = [];
  const scopedDecisions = [];
  const revokedMap = new Map();
  const reviewerMistakes = [];

  for (const ev of Array.isArray(events) ? events : []) {
    if (!ev || ev.speaker !== "owner") continue;
    const op = ev.operation;
    const purposeKey = String(ev.purpose || "").trim().toLowerCase();
    const scopeKey = String(ev.scope || "project").trim().toLowerCase();
    const mapKey = `${purposeKey}::${scopeKey}`;

    if (op === "establish" || op === "add_purpose") {
      revokedMap.delete(purposeKey);
      activeMap.set(mapKey, {
        event_id: ev.event_id,
        purpose: ev.purpose,
        purpose_kind: ev.purpose_kind || "custom",
        scope: ev.scope || "project",
        priority: ev.priority || "unspecified",
        owner_quote: ev.owner_quote,
        recorded_at: ev.recorded_at
      });
    } else if (op === "pivot") {
      if (ev.prior_event_id) {
        for (const [k, v] of activeMap.entries()) {
          if (v.event_id === ev.prior_event_id) activeMap.delete(k);
        }
      } else {
        for (const [k, v] of activeMap.entries()) {
          if (v.scope.toLowerCase() === scopeKey || scopeKey === "project") {
            activeMap.delete(k);
          }
        }
      }
      revokedMap.delete(purposeKey);
      activeMap.set(mapKey, {
        event_id: ev.event_id,
        purpose: ev.purpose,
        purpose_kind: ev.purpose_kind || "custom",
        scope: ev.scope || "project",
        priority: ev.priority || "primary",
        owner_quote: ev.owner_quote,
        prior_event_id: ev.prior_event_id || null,
        recorded_at: ev.recorded_at
      });
    } else if (op === "revoke_purpose") {
      for (const [k, v] of activeMap.entries()) {
        if (v.purpose.toLowerCase() === purposeKey || (ev.prior_event_id && v.event_id === ev.prior_event_id)) {
          activeMap.delete(k);
        }
      }
      revokedMap.set(purposeKey, {
        event_id: ev.event_id,
        purpose: ev.purpose,
        owner_quote: ev.owner_quote,
        recorded_at: ev.recorded_at
      });
    } else if (op === "temp_exception") {
      exceptionsMap.set(ev.event_id, {
        event_id: ev.event_id,
        purpose: ev.purpose,
        scope: ev.scope || "project",
        exempt_categories: Array.isArray(ev.exempt_categories) ? ev.exempt_categories : [],
        end_condition: ev.end_condition || null,
        owner_quote: ev.owner_quote,
        recorded_at: ev.recorded_at
      });
    } else if (op === "end_exception" || op === "revoke_exception") {
      if (ev.prior_event_id && exceptionsMap.has(ev.prior_event_id)) {
        exceptionsMap.delete(ev.prior_event_id);
      } else {
        for (const [id, ex] of exceptionsMap.entries()) {
          if (ex.purpose.toLowerCase() === purposeKey && (scopeKey === "project" || ex.scope.toLowerCase() === scopeKey)) {
            exceptionsMap.delete(id);
          }
        }
      }
    } else if (op === "hypothetical") {
      hypotheticals.push({
        event_id: ev.event_id,
        purpose: ev.purpose,
        scope: ev.scope || "project",
        owner_quote: ev.owner_quote,
        recorded_at: ev.recorded_at
      });
    } else if (op === "scoped_decision") {
      scopedDecisions.push({
        event_id: ev.event_id,
        purpose: ev.purpose,
        scope: ev.scope || "project",
        owner_quote: ev.owner_quote,
        recorded_at: ev.recorded_at
      });
    } else if (op === "attribution_correction") {
      for (const [k, v] of activeMap.entries()) {
        if (v.purpose.toLowerCase() === purposeKey || (ev.prior_event_id && v.event_id === ev.prior_event_id)) {
          activeMap.delete(k);
        }
      }
      reviewerMistakes.push({
        event_id: ev.event_id,
        purpose: ev.purpose,
        owner_quote: ev.owner_quote,
        recorded_at: ev.recorded_at
      });
    }
  }

  return {
    active_purposes: Array.from(activeMap.values()),
    scoped_exceptions: Array.from(exceptionsMap.values()),
    hypothetical_branches: hypotheticals,
    scoped_decisions: scopedDecisions,
    revoked_purposes: Array.from(revokedMap.values()),
    reviewer_mistakes: reviewerMistakes
  };
}

// Genuine factual errors always survive even if the owner shifts to have_fun or learn_by_building.
export function evaluateIntentRelevance(intentState, {
  isFactualError = false,
  threatenedPurpose = "",
  category = "",
  scope = "project"
} = {}) {
  if (isFactualError) {
    return { applicable: true, reason: "Genuine factual error stands regardless of purpose shift." };
  }
  const active = Array.isArray(intentState?.active_purposes) ? intentState.active_purposes : [];
  const exceptions = Array.isArray(intentState?.scoped_exceptions) ? intentState.scoped_exceptions : [];
  const revoked = Array.isArray(intentState?.revoked_purposes) ? intentState.revoked_purposes : [];
  const mistakes = Array.isArray(intentState?.reviewer_mistakes) ? intentState.reviewer_mistakes : [];
  const targetLow = String(threatenedPurpose || "").trim().toLowerCase();
  const scopeLow = String(scope || "project").trim().toLowerCase();
  const catLow = String(category || "").trim().toLowerCase();

  if (targetLow && revoked.some((r) => r.purpose.toLowerCase() === targetLow)) {
    return { applicable: false, reason: `Owner explicitly revoked purpose "${threatenedPurpose}".` };
  }
  if (targetLow && mistakes.some((m) => m.purpose.toLowerCase() === targetLow)) {
    return { applicable: false, reason: `Owner corrected misattributed purpose "${threatenedPurpose}".` };
  }

  for (const ex of exceptions) {
    const scopeMatch = ex.scope.toLowerCase() === "project" || ex.scope.toLowerCase() === scopeLow;
    if (!scopeMatch) continue;
    const purposeMatch = !targetLow || ex.purpose.toLowerCase() === targetLow || ex.purpose.toLowerCase() === "all";
    const catMatch =
      !ex.exempt_categories ||
      ex.exempt_categories.length === 0 ||
      ex.exempt_categories.some((c) => c.toLowerCase() === catLow);
    if (purposeMatch && catMatch) {
      return {
        applicable: false,
        reason: `Suppressed by active owner exception "${ex.event_id}" ("${ex.owner_quote}").`
      };
    }
  }

  if (active.length > 0 && targetLow) {
    const matched = active.find(
      (p) =>
        p.purpose.toLowerCase() === targetLow ||
        p.purpose_kind.toLowerCase() === targetLow ||
        p.owner_quote.toLowerCase() === targetLow ||
        targetLow.includes(p.purpose.toLowerCase())
    );
    if (!matched) {
      return {
        applicable: false,
        reason: `Threatened purpose "${threatenedPurpose}" is not among active owner purposes (${active.map((p) => p.purpose).join(", ")}).`
      };
    }
    return {
      applicable: true,
      matched_purpose: matched,
      reason: `Protects active owner purpose "${matched.purpose}" ("${matched.owner_quote}").`
    };
  }

  return { applicable: true, reason: "No conflicting owner intent suppression." };
}

export function recordOwnerIntentEvent(projectDoc, {
  operation,
  purpose,
  purposeKind = "custom",
  ownerQuote,
  scope = "project",
  priority = "unspecified",
  priorEventId = null,
  endCondition = null,
  exemptCategories = [],
  speaker = "owner",
  now = nowIso
}) {
  if (speaker !== "owner") {
    throw new TruegroundError(
      "OWNER_ONLY_ACTION",
      "Only the owner can establish, pivot, revoke, or exempt project intent.",
      2
    );
  }
  if (!INTENT_OPERATIONS.has(operation)) {
    throw new TruegroundError("INVALID_OPERATION", `Unsupported intent operation "${operation}".`, 2);
  }
  if (!PURPOSE_KINDS.has(purposeKind)) {
    throw new TruegroundError("INVALID_PURPOSE_KIND", `Unsupported purpose kind "${purposeKind}".`, 2);
  }
  const cleanPurpose = String(purpose || "").trim();
  const cleanQuote = String(ownerQuote || "").trim();
  if (!cleanPurpose) throw new TruegroundError("INVALID_INPUT", "purpose is required.", 2);
  if (!cleanQuote) throw new TruegroundError("INVALID_INPUT", "owner_quote (exact owner words) is required.", 2);

  const ts = now();
  const event = {
    event_id: makeId("ie"),
    speaker: "owner",
    operation,
    purpose: cleanPurpose,
    purpose_kind: purposeKind,
    scope: String(scope || "project").trim() || "project",
    priority,
    owner_quote: cleanQuote,
    prior_event_id: priorEventId || null,
    end_condition: endCondition || null,
    exempt_categories: Array.isArray(exemptCategories) ? exemptCategories.map((c) => String(c).trim()).filter(Boolean) : [],
    recorded_at: ts
  };

  projectDoc.intent.events.push(event);
  const resolved = resolveIntentState(projectDoc.intent.events);
  projectDoc.intent = {
    events: projectDoc.intent.events,
    ...resolved
  };

  const withdrawnAlerts = [];
  for (const item of projectDoc.inbox) {
    if (item.status !== "open" || item.kind !== "challenge") continue;
    const check = evaluateIntentRelevance(projectDoc.intent, {
      isFactualError: Boolean(item.is_factual_error),
      threatenedPurpose: item.threatened_purpose || "",
      category: item.category || "",
      scope: item.scope || "project"
    });
    if (!check.applicable) {
      item.status = "withdrawn";
      item.closed_at = ts;
      item.resolution_note = `Withdrawn automatically after owner intent ${event.operation} (${event.event_id}): ${check.reason}`;
      withdrawnAlerts.push(item.id);
    }
  }

  return { event, intent: projectDoc.intent, withdrawn_alerts: withdrawnAlerts };
}
