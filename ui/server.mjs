import crypto from "node:crypto";
import http from "node:http";
import { loadConfig } from "../src/config.mjs";
import { recordOwnerIntentEvent } from "../src/intent.mjs";
import { DECISION_STATUSES, recordLivingDecision, retireAxiom, upsertAxiom, upsertHypothesis } from "../src/ontology.mjs";
import { listProjects, loadProject, mutateProject, nowIso } from "../src/store.mjs";
import { runDecisionWatches } from "../src/watch.mjs";

function renderHtml(csrfToken) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Trueground Owner Console</title>
<style>
  :root {
    --bg: #f8faf7;
    --surface: #eff3ee;
    --line: #dbe2da;
    --ink: #1d261d;
    --muted: #5f6d60;
    --sage: #3d6b47;
    --ochre: #8c6323;
    --clay: #9e4228;
    --slate: #395c7a;
  }
  * { box-sizing: border-box; }
  body { margin: 0; font: 400 15px/1.55 system-ui, -apple-system, Segoe UI, sans-serif; background: var(--bg); color: var(--ink); }
  header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px; padding: 14px 24px; border-bottom: 1px solid var(--line); background: var(--bg); }
  header h1 { margin: 0; font: 600 18px/1.2 Georgia, "Times New Roman", serif; letter-spacing: -0.015em; }
  .layout { display: grid; grid-template-columns: 248px minmax(0, 1fr); min-height: calc(100vh - 57px); }
  aside { border-right: 1px solid var(--line); padding: 18px 16px; background: var(--bg); }
  main { padding: 24px 32px; max-width: 1120px; }
  h2 { margin: 0 0 12px; font: 500 18px/1.25 Georgia, "Times New Roman", serif; letter-spacing: -0.015em; display: flex; justify-content: space-between; align-items: baseline; }
  .section { padding-bottom: 24px; margin-bottom: 24px; border-bottom: 1px solid var(--line); }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(340px, 1fr)); gap: 28px; margin-bottom: 24px; }
  .proj-btn { width: 100%; text-align: left; background: transparent; color: var(--ink); border: 0; border-bottom: 1px solid var(--line); padding: 10px 6px; cursor: pointer; font: inherit; }
  .proj-btn.active { background: var(--surface); border-radius: 6px; border-bottom-color: transparent; padding-inline: 10px; }
  .proj-btn:hover { background: var(--surface); border-radius: 6px; }
  .row-item { border-top: 1px solid var(--line); padding: 12px 0; }
  .row-item:first-of-type { border-top: 0; padding-top: 0; }
  .meta { font-size: 13px; color: var(--muted); margin-top: 4px; }
  .status { font-size: 13px; font-weight: 600; margin-right: 8px; }
  .s-ok { color: var(--sage); }
  .s-warn { color: var(--ochre); }
  .s-bad { color: var(--clay); }
  .s-info { color: var(--slate); }
  button.act { background: transparent; color: var(--ink); border: 1px solid var(--line); padding: 6px 12px; border-radius: 6px; cursor: pointer; font: inherit; font-size: 13px; margin-right: 6px; margin-top: 8px; }
  button.act:hover { background: var(--surface); border-color: var(--muted); }
  button.act.primary { background: var(--ink); color: var(--bg); border-color: var(--ink); }
  button.act.primary:hover { background: var(--sage); border-color: var(--sage); }
  input, select, textarea { width: 100%; background: var(--bg); color: var(--ink); border: 1px solid var(--line); border-radius: 6px; padding: 8px 10px; margin-bottom: 8px; font: inherit; font-size: 14px; }
  .small { font-size: 13px; color: var(--muted); }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 13px; background: var(--surface); padding: 1px 4px; border-radius: 4px; }
  @media (max-width: 820px) { .layout { grid-template-columns: 1fr; } aside { border-right: 0; border-bottom: 1px solid var(--line); } main { padding: 18px; } }
</style>
</head>
<body>
<header>
  <h1>Trueground</h1>
  <div>
    <button class="act" onclick="runWatch(false)">Check local watches</button>
    <button class="act" onclick="runWatch(true)">Check live watches</button>
    <button class="act" onclick="refresh()">Refresh</button>
  </div>
</header>
<div class="layout">
  <aside>
    <div class="small" style="margin-bottom:8px;">Projects</div>
    <div id="projList"></div>
  </aside>
  <main id="content"><div class="small">Loading...</div></main>
</div>
<script>
const CSRF = ${JSON.stringify(csrfToken)};
let currentProject = null;
let stateCache = null;

async function api(url, body = null) {
  const opts = body ? { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Trueground-Token': CSRF }, body: JSON.stringify(body) } : {};
  const r = await fetch(url, opts);
  const j = await r.json();
  if (!r.ok) throw new Error(j.message || j.error || 'Request failed');
  return j;
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function refresh() {
  const data = await api('/api/state' + (currentProject ? '?project=' + encodeURIComponent(currentProject) : ''));
  stateCache = data;
  if (!currentProject && data.project) currentProject = data.project.project_id;
  render();
}

function selectProject(id) { currentProject = id; refresh(); }

async function resolveInbox(id, status) {
  const note = prompt('Optional note:', status === 'resolved' ? 'Addressed' : 'Dismissed by owner');
  if (note === null) return;
  await api('/api/resolve', { project: currentProject, id, status, note });
  refresh();
}

async function setDecisionStatus(id, status) {
  await api('/api/decision-status', { project: currentProject, id, status });
  refresh();
}

async function runWatch(live) {
  if (!currentProject) return;
  try {
    const r = await api('/api/watch', { project: currentProject, live });
    alert('Checked ' + r.checked + ' decision(s): ' + r.triggered.length + ' triggered.');
    refresh();
  } catch (e) { alert('Watch error: ' + e.message); }
}

async function submitIntent(e) {
  e.preventDefault();
  const f = e.target;
  await api('/api/intent', {
    project: currentProject,
    operation: f.op.value,
    purpose: f.purpose.value,
    purpose_kind: f.kind.value,
    scope: f.scope.value || 'project',
    owner_quote: f.quote.value
  });
  f.reset();
  refresh();
}

document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const act = btn.getAttribute('data-act');
  const id = btn.getAttribute('data-id');
  const status = btn.getAttribute('data-status');
  if (act === 'select-project') selectProject(id);
  else if (act === 'resolve-inbox') resolveInbox(id, status);
  else if (act === 'decision-status') setDecisionStatus(id, status);
});

function render() {
  const pl = document.getElementById('projList');
  pl.innerHTML = (stateCache.projects || []).map((p) =>
    '<button class="proj-btn ' + (p.project_id === currentProject ? 'active' : '') + '" data-act="select-project" data-id="' + esc(p.project_id) + '">' +
    '<div><strong>' + esc(p.project_id) + '</strong> <span class="small">rev ' + p.revision + '</span></div>' +
    '<div class="meta">' +
    (p.open_inbox ? p.open_inbox + ' open' : 'clean') +
    (p.failed_checks ? ' · ' + p.failed_checks + ' failed checks' : '') +
    (p.reconsider_decisions ? ' · ' + p.reconsider_decisions + ' reconsider' : '') +
    '</div></button>'
  ).join('') || '<div class="small">No projects yet.</div>';

  const cfg = stateCache.config || {};
  const revLabel = (cfg.reviewer?.provider || 'codex') + (cfg.reviewer?.model ? ':' + cfg.reviewer.model : '');
  const verLabel = cfg.verifier?.enabled === false || cfg.verifier?.provider === 'none'
    ? 'disabled'
    : (cfg.verifier?.provider || 'claude') + (cfg.verifier?.model ? ':' + cfg.verifier.model : '');

  const proj = stateCache.project;
  const main = document.getElementById('content');
  if (!proj) {
    main.innerHTML = '<div class="section"><h2>No project recorded yet</h2><p class="small">Run <code>trueground setup</code> or <code>trueground review</code> inside a workspace. Active models: reviewer <code>' + esc(revLabel) + '</code>, verifier <code>' + esc(verLabel) + '</code>.</p></div>';
    return;
  }

  const openInbox = (proj.inbox || []).filter((i) => i.status === 'open');
  const activeAxioms = (proj.ontology?.axioms || []).filter((a) => a.status === 'active');
  const obsoleteAxioms = (proj.ontology?.axioms || []).filter((a) => a.status === 'obsolete');
  const hyps = proj.ontology?.hypotheses || [];
  const decs = proj.ontology?.decisions || [];
  const checks = proj.checks || [];
  const notes = proj.research_notes || [];
  const usage = proj.usage_totals || { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, provider_cost_usd: 0, calls: 0 };
  const cost = Number(usage.provider_cost_usd ?? usage.claude_cost_usd ?? 0);
  const reviews = [...(proj.reviews || [])].reverse().slice(0, 8);

  main.innerHTML =
    '<div class="section">' +
      '<h2>' + esc(proj.project_id) + '<span class="small">rev ' + proj.revision + '</span></h2>' +
      '<div class="meta">Workspace: <code>' + esc(proj.workspace || 'none') + '</code> · Reviewer: <code>' + esc(revLabel) + '</code> · Verifier: <code>' + esc(verLabel) + '</code></div>' +
      '<div class="meta">Tokens: ' + usage.input_tokens.toLocaleString() + ' in (' + usage.cached_input_tokens.toLocaleString() + ' cached) / ' + usage.output_tokens.toLocaleString() + ' out' + (cost ? ' · $' + cost.toFixed(4) : '') + '</div>' +
    '</div>' +
    '<div class="grid section">' +
      '<div><h2>Owner inbox <span class="small">' + openInbox.length + ' open</span></h2>' +
        (openInbox.length === 0 ? '<div class="small">No unresolved challenges or watch alerts.</div>' : openInbox.map((i) =>
          '<div class="row-item"><div><span class="status ' + (i.kind === 'decision_watch' ? 's-warn' : 's-bad') + '">' + esc(i.kind) + '</span><strong>' + esc(i.title) + '</strong></div>' +
          '<div class="meta">' + esc(i.summary) + '</div>' +
          (i.next_check ? '<div class="meta">Next check: ' + esc(i.next_check) + '</div>' : '') +
          '<div><button class="act primary" data-act="resolve-inbox" data-id="' + esc(i.id) + '" data-status="resolved">Resolve</button>' +
          '<button class="act" data-act="resolve-inbox" data-id="' + esc(i.id) + '" data-status="withdrawn">Dismiss</button></div></div>'
        ).join('')) +
      '</div>' +
      '<div><h2>Living decisions <span class="small">' + decs.length + '</span></h2>' +
        (decs.length === 0 ? '<div class="small">No tracked decisions yet.</div>' : decs.map((d) => {
          const cls = d.status === 'reconsider' ? 's-warn' : (d.status === 'active' || d.status === 'reaffirmed' ? 's-ok' : 's-info');
          return '<div class="row-item"><div><span class="status ' + cls + '">' + esc(d.status) + '</span><strong>' + esc(d.title) + '</strong> <span class="small">' + esc(d.id) + '</span></div>' +
            '<div class="meta">Choice: ' + esc(d.choice) + '</div>' +
            '<div class="meta">Reconsider if: ' + esc(d.would_reconsider_if || 'not set') + ' · Premises: ' + esc((d.premise_ids || []).join(', ') || 'none') + '</div>' +
            (d.status === 'draft' ? '<button class="act primary" data-act="decision-status" data-id="' + esc(d.id) + '" data-status="active">Approve</button>' : '') +
            (d.status === 'reconsider' ? '<button class="act primary" data-act="decision-status" data-id="' + esc(d.id) + '" data-status="reaffirmed">Reaffirm</button><button class="act" data-act="decision-status" data-id="' + esc(d.id) + '" data-status="changed">Mark changed</button>' : '') +
            '</div>';
        }).join('')) +
      '</div>' +
    '</div>' +
    '<div class="grid section">' +
      '<div><h2>Verified axioms <span class="small">' + activeAxioms.length + ' active / ' + obsoleteAxioms.length + ' obsolete</span></h2>' +
        activeAxioms.map((a) => '<div class="row-item"><div><span class="status s-ok">axiom</span><strong>' + esc(a.subject) + '</strong> <span class="small">' + esc(a.id) + ' · ' + a.independent_source_count + ' src</span></div><div class="meta">' + esc(a.statement) + '</div></div>').join('') +
        obsoleteAxioms.map((a) => '<div class="row-item"><div><span class="status s-bad">obsolete</span><strong>' + esc(a.subject) + '</strong></div><div class="meta">Old: ' + esc(a.statement) + ' · Why: ' + esc(a.obsolete_reason) + '</div></div>').join('') +
        (!activeAxioms.length && !obsoleteAxioms.length ? '<div class="small">No axioms recorded yet.</div>' : '') +
      '</div>' +
      '<div><h2>Hypotheses & checks <span class="small">' + hyps.length + ' / ' + checks.length + '</span></h2>' +
        hyps.map((h) => '<div class="row-item"><div><span class="status ' + (h.status === 'falsified' ? 's-bad' : h.status === 'confirmed' ? 's-ok' : 's-info') + '">' + esc(h.status) + '</span><strong>' + esc(h.subject) + '</strong> <span class="small">' + esc(h.id) + '</span></div><div class="meta">' + esc(h.statement) + '</div>' + (h.falsify_if ? '<div class="meta">Falsify if: ' + esc(h.falsify_if) + '</div>' : '') + '</div>').join('') +
        checks.map((c) => '<div class="row-item"><div><span class="status ' + (c.status === 'failed' ? 's-bad' : c.status === 'passed' ? 's-ok' : 's-warn') + '">' + esc(c.status) + '</span><strong>' + esc(c.check_id) + '</strong></div><div class="meta">' + esc(c.observed || c.criterion) + '</div></div>').join('') +
        (!hyps.length && !checks.length ? '<div class="small">No hypotheses or checks yet.</div>' : '') +
      '</div>' +
    '</div>' +
    '<div class="grid">' +
      '<div><h2>Owner intent ledger</h2>' +
        (proj.intent?.active_purposes || []).map((p) => '<div class="row-item"><div><span class="status s-ok">' + esc(p.purpose_kind) + '</span><strong>' + esc(p.purpose) + '</strong> <span class="small">' + esc(p.scope) + '</span></div><div class="meta">"' + esc(p.owner_quote) + '"</div></div>').join('') +
        (proj.intent?.scoped_exceptions || []).map((ex) => '<div class="row-item"><div><span class="status s-warn">exception</span><strong>' + esc(ex.purpose) + '</strong></div><div class="meta">"' + esc(ex.owner_quote) + '"</div></div>').join('') +
        '<form onsubmit="submitIntent(event)" style="margin-top:14px;">' +
          '<select name="op"><option value="establish">establish</option><option value="add_purpose">add_purpose</option><option value="pivot">pivot</option><option value="temp_exception">temp_exception</option><option value="revoke_purpose">revoke_purpose</option></select>' +
          '<select name="kind"><option value="research">research</option><option value="solve_quickly">solve_quickly</option><option value="learn_by_building">learn_by_building</option><option value="have_fun">have_fun</option><option value="explore">explore</option><option value="distribute_freely">distribute_freely</option><option value="sell">sell</option><option value="custom">custom</option></select>' +
          '<input name="purpose" placeholder="Purpose name (e.g. accuracy)" required />' +
          '<input name="scope" placeholder="Scope (default: project)" />' +
          '<textarea name="quote" rows="2" placeholder="Your exact words..." required></textarea>' +
          '<button class="act primary" type="submit">Record owner intent</button>' +
        '</form>' +
      '</div>' +
      '<div><h2>Recent reviews & research notes <span class="small">' + reviews.length + ' / ' + notes.length + '</span></h2>' +
        (notes.length > 0 ? notes.slice(-5).reverse().map((n) =>
          '<div class="row-item"><div><span class="status s-info">note</span><strong>' + esc(n.title) + '</strong> <span class="small">' + esc(n.topic) + '</span></div>' +
          '<div class="meta">' + esc(n.summary) + '</div>' +
          '<div class="meta"><code>' + esc(n.path) + '</code></div></div>'
        ).join('') : '') +
        (reviews.length === 0 ? '<div class="small">No reviews yet.</div>' : reviews.map((r) =>
          '<div class="row-item"><div><span class="status ' + (r.route === 'nudge_issued' ? 's-bad' : r.route === 'closed_silent' ? 's-ok' : 's-warn') + '">' + esc(r.route) + '</span><strong>rev ' + r.revision + '</strong> <span class="small">' + esc(r.reviewer) + ' · ' + r.elapsed_ms + 'ms</span></div>' +
          '<div class="meta">' + esc(r.summary || r.route_reason) + '</div></div>'
        ).join('')) +
      '</div>' +
    '</div>';
}

refresh();
</script>
</body>
</html>`;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 512 * 1024) reject(new Error("Payload too large"));
    });
    req.on("end", () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

export function createUiServer({ stateDir }) {
  const csrfToken = crypto.randomBytes(24).toString("hex");
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const sendJson = (status, data) => {
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify(data));
    };

    try {
      if (req.method === "GET" && url.pathname === "/") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(renderHtml(csrfToken));
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/state") {
        const cfg = loadConfig(stateDir);
        const projects = listProjects(stateDir);
        const reqProj = url.searchParams.get("project") || cfg.default_project || projects[0]?.project_id || null;
        const project = reqProj ? loadProject(stateDir, reqProj) : null;
        sendJson(200, { projects, project, config: cfg });
        return;
      }
      if (req.method === "POST") {
        if (req.headers["x-trueground-token"] !== csrfToken) {
          sendJson(403, { error: "CSRF_FORBIDDEN", message: "Missing or invalid X-Trueground-Token header." });
          return;
        }
        const body = await readJsonBody(req);
        const projectId = body.project || loadConfig(stateDir).default_project || "default";

        if (url.pathname === "/api/resolve") {
          const nextStatus = body.status || "resolved";
          if (!["resolved", "withdrawn", "open"].includes(nextStatus)) {
            throw new Error(`Invalid inbox status "${nextStatus}"`);
          }
          const { result } = mutateProject(stateDir, projectId, (doc) => {
            const item = doc.inbox.find((i) => i.id === body.id);
            if (!item) throw new Error("Inbox item not found");
            item.status = nextStatus;
            item.closed_at = nextStatus === "open" ? null : nowIso();
            item.resolution_note = body.note || "";
            return item;
          });
          sendJson(200, { ok: true, item: result });
          return;
        }
        if (url.pathname === "/api/decision-status") {
          const nextStatus = body.status || "active";
          if (!DECISION_STATUSES.has(nextStatus)) {
            throw new Error(`Invalid decision status "${nextStatus}"`);
          }
          const { result } = mutateProject(stateDir, projectId, (doc) => {
            const dec = doc.ontology.decisions.find((d) => d.id === body.id);
            if (!dec) throw new Error("Decision not found");
            const ts = nowIso();
            dec.status = nextStatus;
            if (nextStatus !== "draft") {
              dec.owner_approved = true;
              if (!dec.approved_at) dec.approved_at = ts;
            }
            dec.updated_at = ts;
            dec.history.push({ action: "owner_ui_update", status: dec.status, at: ts });
            return dec;
          });
          sendJson(200, { ok: true, decision: result });
          return;
        }
        if (url.pathname === "/api/intent") {
          const { result } = mutateProject(stateDir, projectId, (doc) =>
            recordOwnerIntentEvent(doc, {
              operation: body.operation || "establish",
              purpose: body.purpose,
              purposeKind: body.purpose_kind || "custom",
              ownerQuote: body.owner_quote,
              scope: body.scope || "project",
              speaker: "owner"
            })
          );
          sendJson(200, { ok: true, ...result });
          return;
        }
        if (url.pathname === "/api/watch") {
          const summary = runDecisionWatches({ stateDir, projectId, live: Boolean(body.live), notify: false });
          sendJson(200, summary);
          return;
        }
        if (url.pathname === "/api/axiom") {
          const { result } = mutateProject(stateDir, projectId, (doc) =>
            body.retire_id
              ? retireAxiom(doc, { id: body.retire_id, reason: body.reason, replacementStatement: body.replacement, verifiedBy: "owner" })
              : upsertAxiom(doc, { statement: body.statement, subject: body.subject, scope: body.scope || "project", verifiedBy: "owner" })
          );
          sendJson(200, { ok: true, ...result });
          return;
        }
        if (url.pathname === "/api/hypothesis") {
          const { result } = mutateProject(stateDir, projectId, (doc) =>
            upsertHypothesis(doc, {
              id: body.id || null,
              statement: body.statement,
              subject: body.subject,
              status: body.status || "open",
              confirmIf: body.confirm_if || "",
              falsifyIf: body.falsify_if || "",
              testCriteria: body.test_criteria || "",
              by: "owner"
            })
          );
          sendJson(200, { ok: true, ...result });
          return;
        }
        if (url.pathname === "/api/decision") {
          const { result } = mutateProject(stateDir, projectId, (doc) =>
            recordLivingDecision(doc, {
              id: body.id || null,
              title: body.title,
              goal: body.goal,
              choice: body.choice,
              premiseIds: body.premise_ids || [],
              supportRule: body.support_rule || "all_required",
              wouldReconsiderIf: body.would_reconsider_if || "",
              ownerApproved: true
            })
          );
          sendJson(200, { ok: true, decision: result });
          return;
        }
      }
      sendJson(404, { error: "NOT_FOUND" });
    } catch (err) {
      sendJson(400, { error: err.code || "BAD_REQUEST", message: err.message });
    }
  });
  return { server, csrfToken };
}

export function startUiServer({ stateDir, port = 4318 }) {
  const { server, csrfToken } = createUiServer({ stateDir });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, csrfToken, port: addr.port, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}
