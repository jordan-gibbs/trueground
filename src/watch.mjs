import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "./config.mjs";
import { filterSubstantiveEvidence, normalizeEvidenceList, retireAxiom } from "./ontology.mjs";
import { createRuntime, sendOsToast } from "./runtime.mjs";
import {
  TruegroundError,
  appendEventLog,
  loadProject,
  makeId,
  mutateProject,
  nowIso,
  shortHash
} from "./store.mjs";

// Read-only loader for Trueground Format v2 evidence bundles.
export function loadLocalEvidenceStore(evidenceDir) {
  if (!evidenceDir) return { cards: [], domains: [] };
  const root = path.resolve(evidenceDir);
  if (!fs.existsSync(root)) return { cards: [], domains: [] };

  const bundleFiles = [];
  const stat = fs.statSync(root);
  if (stat.isFile()) {
    bundleFiles.push(root);
  } else {
    const treePath = path.join(root, "tree.json");
    if (fs.existsSync(treePath)) {
      try {
        const tree = JSON.parse(fs.readFileSync(treePath, "utf8"));
        for (const n of Array.isArray(tree.nodes) ? tree.nodes : []) {
          if (!n?.rel_dir) continue;
          const cand = path.resolve(root, n.rel_dir, "bundle.json");
          if (!path.relative(root, cand).startsWith("..") && fs.existsSync(cand)) {
            bundleFiles.push(cand);
          }
        }
      } catch {
        // Fallback to directory walk below.
      }
    }
    if (bundleFiles.length === 0) {
      const queue = [root];
      while (queue.length > 0 && bundleFiles.length < 256) {
        const cur = queue.shift();
        for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
          if (ent.isSymbolicLink()) continue;
          const full = path.join(cur, ent.name);
          if (ent.isFile() && ent.name === "bundle.json") bundleFiles.push(full);
          else if (ent.isDirectory() && !ent.name.startsWith(".")) queue.push(full);
        }
      }
    }
  }

  const cards = [];
  const domains = new Set();
  for (const bf of bundleFiles) {
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(bf, "utf8"));
    } catch {
      continue;
    }
    if (!raw || raw.format !== 2 || !Array.isArray(raw.cards)) continue;
    const domain = raw.node?.path || path.basename(path.dirname(bf));
    domains.add(domain);
    const withdrawn = new Set();
    for (const t of Array.isArray(raw.tombstones) ? raw.tombstones : []) {
      if (t?.delete_key) withdrawn.add(t.delete_key);
      if (t?.card_id) withdrawn.add(t.card_id);
      if (t?.id) withdrawn.add(t.id);
    }
    for (const c of raw.cards) {
      if (!c || !c.id) continue;
      if (withdrawn.has(c.id) || (c.delete_key && withdrawn.has(c.delete_key))) continue;
      const firstSource = Array.isArray(c.sources)
        ? c.sources.find((s) => s && (s.quote || s.url)) || c.sources[0] || null
        : null;
      const providerSubj =
        c.payload?.identity?.provider ||
        (Array.isArray(c.payload?.providers) && c.payload.providers.length > 0 ? c.payload.providers.join(", ") : "");
      cards.push({
        id: String(c.id),
        domain: String(c.cartridge || domain),
        subject: String(c.subject || providerSubj || c.category || ""),
        title: String(c.title || ""),
        canonical_fact: String(c.canonical_fact || c.summary || c.rendered || ""),
        quote: String(c.quote || firstSource?.quote || ""),
        source_url: String(c.source_url || firstSource?.url || ""),
        observed_date: c.observed_date || c.last_verified || firstSource?.verified_at || c.event_date || null,
        effective_date: c.effective_date || c.event_date || null
      });
    }
  }
  return { cards, domains: Array.from(domains).sort() };
}

const EVIDENCE_STOPWORDS = new Set([
  "the", "and", "for", "that", "with", "this", "from", "are", "was", "were", "have", "has", "had",
  "not", "but", "you", "your", "our", "can", "will", "all", "any", "its", "into", "onto", "about",
  "after", "before", "when", "what", "which", "where", "there", "their", "they", "them", "then",
  "than", "only", "also", "just", "more", "most", "very", "some", "such", "been", "being", "would",
  "could", "should", "does", "did", "done", "make", "made", "use", "used", "using", "run", "running",
  "file", "files", "code", "test", "tests", "pass", "passed", "passing", "check", "checks", "turn",
  "turns", "true", "false", "null", "undefined", "none", "yes", "now", "here", "line", "lines",
  "update", "updated", "change", "changed", "fix", "fixed", "add", "added", "remove", "removed",
  "show", "read", "write", "edit", "work", "working", "local", "repo", "git", "commit", "push",
  "branch", "json", "text", "output", "input", "error", "errors", "status", "summary", "review",
  "session", "chat", "agent", "agents", "user", "owner", "goal", "goals", "task", "tasks", "step",
  "steps", "note", "notes", "new", "old", "per", "via", "set", "get", "keep", "clean", "ready",
  "ship", "build", "built", "live", "verified", "verify", "report", "data", "script", "scripts",
  "model", "models", "default", "config", "flag", "flags", "hook", "hooks", "prompt", "prompts"
]);

function tokenizeEvidence(text) {
  const raw = String(text || "").toLowerCase().match(/[a-z0-9][a-z0-9._/-]{1,}/g) || [];
  const out = [];
  for (const tok of raw) {
    const clean = tok.replace(/^[._/-]+|[._/-]+$/g, "");
    if (clean.length < 2 || EVIDENCE_STOPWORDS.has(clean)) continue;
    if (/^\d+$/.test(clean) && clean.length < 4) continue;
    out.push(clean);
  }
  return Array.from(new Set(out));
}

export function searchLocalEvidence(
  evidenceDir,
  query,
  { limit = 10, minHits = null, requireTitleOrSubject = false } = {}
) {
  const store = loadLocalEvidenceStore(evidenceDir);
  const terms = tokenizeEvidence(query);
  if (terms.length === 0) return { domains: store.domains, total_cards: store.cards.length, matches: [] };
  const querySet = new Set(terms);
  const effMinHits = Number.isInteger(minHits) && minHits > 0
    ? Math.min(minHits, terms.length)
    : 1;
  const scored = [];
  for (const card of store.cards) {
    const subjectTokens = tokenizeEvidence(card.subject);
    const headerRaw = `${card.domain} ${card.subject} ${card.title}`.toLowerCase();
    const headerTokens = new Set(tokenizeEvidence(headerRaw));
    const bodyRaw = `${card.canonical_fact} ${card.quote}`.toLowerCase();
    const bodyTokens = new Set(tokenizeEvidence(bodyRaw));
    let headerHits = 0;
    let bodyHits = 0;
    for (const t of terms) {
      const hasCompound = /[._/-]/.test(t) && t.length >= 4;
      const inHeader = headerTokens.has(t) || (hasCompound && headerRaw.includes(t));
      if (inHeader) {
        headerHits += 1;
      } else if (bodyTokens.has(t) || (hasCompound && bodyRaw.includes(t))) {
        bodyHits += 1;
      }
    }
    const distinctHits = headerHits + bodyHits;
    if (distinctHits < effMinHits) continue;
    const fullSubjectMatch = subjectTokens.length > 0 && subjectTokens.every((st) => querySet.has(st));
    const score = headerHits * 3 + bodyHits + (fullSubjectMatch ? 3 : 0);
    if (requireTitleOrSubject) {
      const strongHeader = headerHits >= 2 && score >= 7;
      const strongSubject = fullSubjectMatch && distinctHits >= 3 && score >= 6;
      if (!strongHeader && !strongSubject) continue;
    }
    scored.push({ card, score, headerHits, distinctHits });
  }
  scored.sort((a, b) => (b.score - a.score) || (b.headerHits - a.headerHits) || (b.distinctHits - a.distinctHits));
  return {
    domains: store.domains,
    total_cards: store.cards.length,
    matches: scored.slice(0, limit).map((s) => s.card)
  };
}

export function runDecisionWatches({
  stateDir,
  projectId,
  evidenceDir = null,
  live = false,
  reviewerProvider = null,
  reviewerModel = null,
  fakeHandler = null,
  notify = null,
  timeoutMs = 180_000,
  now = nowIso
}) {
  const cfg = loadConfig(stateDir);
  const effectiveProject = projectId || cfg.default_project || "default";
  const effectiveEvidenceDir = evidenceDir || cfg.evidence_dir || null;
  const currentDoc = loadProject(stateDir, effectiveProject);
  if (!currentDoc) {
    throw new TruegroundError("PROJECT_NOT_FOUND", `Project "${effectiveProject}" does not exist.`, 2);
  }

  const activeDecisions = (currentDoc.ontology?.decisions || []).filter(
    (d) => d.owner_approved !== false && (d.status === "active" || d.status === "reaffirmed" || d.status === "reconsider")
  );
  if (activeDecisions.length === 0) {
    return {
      project_id: effectiveProject,
      evidence_store_available: Boolean(effectiveEvidenceDir && fs.existsSync(effectiveEvidenceDir)),
      checked: 0,
      unconfigured: [],
      triggered: [],
      candidates: [],
      quiet: []
    };
  }

  const localMatchesByDec = new Map();
  const evidenceStoreAvailable = Boolean(effectiveEvidenceDir && fs.existsSync(effectiveEvidenceDir));
  const localConfiguredIds = new Set();
  if (evidenceStoreAvailable) {
    const store = loadLocalEvidenceStore(effectiveEvidenceDir);
    for (const dec of activeDecisions) {
      if (!dec.watch) continue;
      localConfiguredIds.add(dec.id);
      const w = dec.watch;
      const seen = new Set(w.seen_evidence_keys || []);
      const matches = [];
      for (const card of store.cards) {
        if (!card.quote || !card.quote.trim()) continue;
        const domainOk = w.topic
          ? card.domain.toLowerCase().includes(w.topic.toLowerCase())
          : (!w.subject || card.subject.toLowerCase().includes(w.subject.toLowerCase()) || card.title.toLowerCase().includes(w.subject.toLowerCase()));
        if (!domainOk) continue;
        const text = `${card.subject} ${card.title} ${card.canonical_fact} ${card.quote}`.toLowerCase();
        if (w.exclude_terms?.some((ex) => text.includes(ex.toLowerCase()))) continue;
        if (w.scope_must_match?.length > 0 && !w.scope_must_match.every((sc) => text.includes(sc.toLowerCase()))) {
          continue;
        }
        const termHit =
          !w.match_terms ||
          w.match_terms.length === 0 ||
          w.match_terms.some((mt) => text.includes(mt.toLowerCase()));
        if (!termHit) continue;
        const evKey = `local:${card.domain}:${card.id}:${shortHash(`${card.canonical_fact}|${card.quote}`)}`;
        if (seen.has(evKey)) continue;
        matches.push({ evKey, card });
      }
      if (matches.length > 0) localMatchesByDec.set(dec.id, matches);
    }
  }

  let liveFindings = [];
  if (live) {
    const runtime = createRuntime({
      reviewerProvider: reviewerProvider || cfg.reviewer?.provider || "codex",
      reviewerModel: reviewerModel !== null && reviewerModel !== undefined ? reviewerModel : (cfg.reviewer?.model ?? null),
      reviewerEffort: cfg.reviewer?.reasoning_effort || "medium",
      reviewerBaseUrl: cfg.reviewer?.base_url || null,
      reviewerApiKeyEnv: cfg.reviewer?.api_key_env || null,
      verifierEnabled: false,
      fakeHandler
    });
    const payload = activeDecisions.map((d) => ({
      decision_id: d.id,
      title: d.title,
      choice: d.choice,
      would_reconsider_if: d.would_reconsider_if,
      watch: d.watch,
      linked_axioms: (d.premise_ids || [])
        .map((pid) => currentDoc.ontology.axioms.find((a) => a.id === pid && a.status === "active"))
        .filter(Boolean)
        .map((a) => ({ id: a.id, subject: a.subject, statement: a.statement, effective_at: a.effective_at }))
    }));
    const prompt = [
      "You are Trueground Living Decision Watch with live web search.",
      "For each active decision below, search authoritative primary sources to check whether its would_reconsider_if condition or linked axioms have materially changed in the real world.",
      "Set premise_broken=true ONLY when authoritative, dated, quoted evidence proves a premise changed enough to reconsider the decision. Otherwise set premise_broken=false.",
      "If a specific linked_axiom broke, put its exact axiom ID in broken_premise_id. If no specific linked axiom ID applies or attribution is uncertain, set broken_premise_id to empty string \"\".",
      "Every URL and quote MUST come from real pages you opened via web search during this run.",
      "Return ONLY valid JSON matching the required schema.",
      "",
      JSON.stringify({ today: now().slice(0, 10), decisions: payload }, null, 2)
    ].join("\n");
    const liveRes = runtime.runWatchLive({ prompt, timeoutMs });
    liveFindings = Array.isArray(liveRes?.data?.findings) ? liveRes.data.findings : [];
  }

  const { result: summary } = mutateProject(
    stateDir,
    effectiveProject,
    (doc) => {
      const ts = now();
      const triggered = [];
      const candidates = [];
      const quiet = [];
      const inconclusive = [];
      const unconfigured = [];
      const affectedByPropagation = new Set();
      let checkedCount = 0;

      for (const dec of doc.ontology.decisions) {
        if (dec.owner_approved === false || (dec.status !== "active" && dec.status !== "reaffirmed" && dec.status !== "reconsider")) {
          continue;
        }
        const wasChecked = live || localConfiguredIds.has(dec.id);
        if (!wasChecked) {
          unconfigured.push(dec.id);
          continue;
        }
        checkedCount += 1;
        if (dec.watch) dec.watch.last_checked_at = ts;

        const localHits = localMatchesByDec.get(dec.id) || [];
        const liveForDec = liveFindings.filter((f) => f && f.decision_id === dec.id);
        const liveHits = liveForDec.filter((f) => f.premise_broken === true);
        if (localHits.length === 0 && liveHits.length === 0) {
          if (live && liveForDec.length === 0) inconclusive.push(dec.id);
          else quiet.push(dec.id);
          continue;
        }

        if (localHits.length > 0) {
          const localEv = [];
          for (const lh of localHits) {
            if (dec.watch) dec.watch.seen_evidence_keys.push(lh.evKey);
            localEv.push({
              locator: lh.card.source_url || `local:${lh.card.domain}/${lh.card.id}`,
              quote: lh.card.quote,
              origin: "public_secondary",
              scope: "global",
              effective_at: lh.card.effective_date || ts
            });
          }
          const normLocal = normalizeEvidenceList(localEv, () => ts);
          const localReason = `Watched snapshot candidate matched: ${localHits[0].card.title || localHits[0].card.canonical_fact}`;
          const candKey = `watch_cand:${dec.id}:${localHits[0].evKey}`;
          if (!doc.inbox.some((i) => i.status === "open" && i.dedup_key === candKey)) {
            doc.inbox.push({
              id: makeId("inb"),
              kind: "watch_candidate",
              dedup_key: candKey,
              status: "open",
              decision_id: dec.id,
              title: `Snapshot candidate for "${dec.title}"`,
              summary: localReason,
              next_check: dec.next_check || dec.would_reconsider_if,
              evidence: normLocal.items,
              created_at: ts
            });
          }
          dec.history.push({ action: "watch_candidate_matched", reason: localReason, at: ts });
          candidates.push({ decision_id: dec.id, title: dec.title, reason: localReason, evidence_count: normLocal.items.length });
        }

        let triggeredThisDec = false;
        for (const liveHit of liveHits) {
          const normLive = normalizeEvidenceList(liveHit.evidence || [], () => ts);
          const subLive = filterSubstantiveEvidence(normLive.items, "global");
          const targetPremiseId = String(liveHit.broken_premise_id || "").trim();
          const matchedLinkedAxiom =
            targetPremiseId && Array.isArray(dec.premise_ids) && dec.premise_ids.includes(targetPremiseId)
              ? doc.ontology.axioms.find((a) => a.id === targetPremiseId && a.status === "active")
              : null;

          if (matchedLinkedAxiom && subLive.length > 0) {
            const ret = retireAxiom(doc, {
              id: matchedLinkedAxiom.id,
              reason: liveHit.summary,
              replacementStatement: liveHit.replacement_truth || null,
              evidence: subLive,
              verifiedBy: "watch_live",
              now: () => ts
            });
            for (const affId of ret.affected_decisions) affectedByPropagation.add(affId);
            if (ret.affected_decisions.includes(dec.id)) {
              triggeredThisDec = true;
              triggered.push({
                decision_id: dec.id,
                title: dec.title,
                retired_premise_id: matchedLinkedAxiom.id,
                affected_decisions: ret.affected_decisions,
                reason: liveHit.summary,
                evidence_count: subLive.length
              });
            }
          } else {
            const liveCandKey = `watch_live_cand:${dec.id}:${shortHash(liveHit.summary || "")}`;
            if (!doc.inbox.some((i) => i.status === "open" && i.dedup_key === liveCandKey)) {
              doc.inbox.push({
                id: makeId("inb"),
                kind: "watch_candidate",
                dedup_key: liveCandKey,
                status: "open",
                decision_id: dec.id,
                title: `Live watch candidate for "${dec.title}"`,
                summary: liveHit.summary,
                next_check: dec.next_check || dec.would_reconsider_if,
                evidence: subLive,
                created_at: ts
              });
            }
            candidates.push({
              decision_id: dec.id,
              title: dec.title,
              reason: liveHit.summary,
              note: !matchedLinkedAxiom ? "Unattributed broken_premise_id; no axiom retired." : "Insufficient substantive evidence; no axiom retired.",
              evidence_count: subLive.length
            });
          }
        }
        if (liveHits.length > 0 && !triggeredThisDec && localHits.length === 0) {
          quiet.push(dec.id);
        }
      }

      const finalQuiet = quiet.filter((id) => !affectedByPropagation.has(id));
      return {
        project_id: effectiveProject,
        evidence_store_available: evidenceStoreAvailable,
        checked: checkedCount,
        unconfigured,
        inconclusive,
        triggered,
        candidates,
        quiet: finalQuiet
      };
    },
    { now }
  );

  appendEventLog(stateDir, effectiveProject, {
    type: "watch",
    live: Boolean(live),
    checked: summary.checked,
    triggered: summary.triggered.length
  });

  const shouldNotify = notify !== null ? Boolean(notify) : Boolean(cfg.ui?.toast_notifications && !fakeHandler);
  if (shouldNotify && summary.triggered.length > 0) {
    sendOsToast(
      `Trueground Watch [${effectiveProject}]: ${summary.triggered.length} decision(s) to reconsider`,
      summary.triggered[0].reason
    );
  }
  return summary;
}
