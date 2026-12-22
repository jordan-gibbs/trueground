import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { parseOverseerList, readCachedModelCatalog } from "./catalog.mjs";
import { VALID_OVERSEER_STRATEGIES, VALID_PROVIDERS, VALID_VERIFIER_PROVIDERS, loadConfig } from "./config.mjs";
import { accumulateSavingsTotals, estimateLandscapeSavings, lookupLandscapeEvidence, resolveLandscapeEndpoint } from "./landscape.mjs";
import {
  buildCompactOntologyContext,
  recordLivingDecision,
  upsertHypothesis
} from "./ontology.mjs";
import { runReview } from "./review.mjs";
import { TruegroundError, deriveProjectIdFromCwd, findWorkspaceRoot, listProjects, loadProject, mutateProject } from "./store.mjs";
import { runDecisionWatches, searchLocalEvidence } from "./watch.mjs";

const PROTOCOL_VERSION = "2024-11-05";

export const MCP_TOOLS = [
  {
    name: "trueground_review",
    description:
      "Run an independent Trueground adversarial review (blind Pass 1, native read-only workspace/web investigation in Pass 2, and independent Pass 3 verifier on material objections or check clearances). Supports optional per-call model selection when allowed by owner config.",
    inputSchema: {
      type: "object",
      required: ["goal", "proposal"],
      properties: {
        project: { type: "string", description: "Project ID (defaults to configured default_project)." },
        goal: { type: "string", description: "Owner's actual goal (keep free of your draft proposal so Pass 1 stays blind)." },
        proposal: { type: "string", description: "Your current plan, claim, implementation summary, or next step." },
        work_item: { type: "string", description: "Concrete next action or commitment about to be executed." },
        phase: { type: "string", enum: ["exploring", "deciding", "committing"], default: "deciding" },
        constraints: { type: "array", items: { type: "string" }, description: "Known owner constraints or tolerances." },
        workspace: { type: "string", description: "Optional repository/workspace directory path to inspect read-only (defaults to the active repo root or configured default_workspace)." },
        web: { type: "boolean", description: "Enable live web research during Pass 2/3 (defaults to owner config)." },
        skip_blind: { type: "boolean", description: "Skip blind Pass 1 for quick iterative code checks.", default: false },
        reviewer_provider: {
          type: "string",
          enum: ["codex", "claude", "gemini", "opencode", "copilot", "cursor-agent", "amp", "cline", "pi", "openai-compatible"],
          description: "Optional reviewer provider override (e.g. codex, claude, gemini, opencode, copilot, cursor-agent, amp, cline, pi)."
        },
        reviewer_model: { type: "string", description: "Optional reviewer model override (e.g. gpt-6.3-astra, claude-opus-5-6, opus, gemini-4-carbon)." },
        reviewer_effort: { type: "string", description: "Optional reasoning effort override (low, medium, high, xhigh, max)." },
        overseers: {
          type: "array",
          items: { type: "string" },
          description: "Optional multi-vendor overseer panel (e.g. ['codex:gpt-6.3-astra', 'gemini:auto'])."
        },
        overseer_strategy: {
          type: "string",
          enum: ["all", "rotate"],
          description: "Multi-vendor panel mode: 'all' runs every overseer in Pass 2 and escalates splits to Pass 3; 'rotate' cycles vendors per turn."
        },
        verifier_provider: {
          type: "string",
          enum: ["codex", "claude", "gemini", "opencode", "copilot", "cursor-agent", "amp", "cline", "pi", "openai-compatible"],
          description: "Optional Pass 3 verifier provider override (requires owner policy.allow_agent_model_override=true; working agents cannot disable an enabled verifier)."
        },
        verifier_model: { type: "string", description: "Optional Pass 3 verifier model override." }
      }
    }
  },
  {
    name: "trueground_status",
    description:
      "Inspect a project's active owner intent, outstanding failed checks, open challenges, living decisions needing reconsideration, active axioms, open hypotheses, and active reviewer/verifier config.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "Project ID (omit to inspect active workspace project and list all projects)." },
        workspace: { type: "string", description: "Optional repository/workspace path to resolve the workspace-scoped project ID." }
      }
    }
  },
  {
    name: "trueground_ontology",
    description:
      "Read the project's epistemic graph: active axioms, obsolete premises, hypotheses with falsification criteria, living decisions, checks, and saved research notes.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string" },
        workspace: { type: "string" },
        section: { type: "string", enum: ["all", "axioms", "obsolete", "hypotheses", "decisions", "checks", "research"], default: "all" }
      }
    }
  },
  {
    name: "trueground_hypothesis",
    description:
      "Pre-register a testable hypothesis with explicit confirmation/falsification criteria BEFORE running an experiment, or attach new observed claims to an existing hypothesis.",
    inputSchema: {
      type: "object",
      required: ["statement", "subject"],
      properties: {
        project: { type: "string" },
        workspace: { type: "string" },
        id: { type: "string", description: "Existing hypothesis ID to update (omit to register new)." },
        statement: { type: "string" },
        subject: { type: "string" },
        scope: { type: "string", default: "project" },
        status: { type: "string", enum: ["open", "testing", "abandoned"], default: "open" },
        confirm_if: { type: "string" },
        falsify_if: { type: "string" },
        test_criteria: { type: "string" },
        evidence: { type: "array", items: { type: "object" } },
        linked_decision_ids: { type: "array", items: { type: "string" } }
      }
    }
  },
  {
    name: "trueground_decide",
    description:
      "Propose a living decision linked to supporting axiom/hypothesis IDs and an explicit reconsideration trigger (recorded as draft until owner approves).",
    inputSchema: {
      type: "object",
      required: ["title", "goal", "choice", "would_reconsider_if"],
      properties: {
        project: { type: "string" },
        workspace: { type: "string" },
        id: { type: "string" },
        title: { type: "string" },
        goal: { type: "string" },
        choice: { type: "string" },
        alternatives: { type: "array", items: { type: "string" } },
        premise_ids: { type: "array", items: { type: "string" } },
        support_rule: { type: "string", enum: ["all_required", "any_sufficient"], default: "all_required" },
        would_reconsider_if: { type: "string" },
        next_check: { type: "string" },
        watch: { type: "object" }
      }
    }
  },
  {
    name: "trueground_check_watches",
    description:
      "Check active living decisions and axioms against local Trueground snapshots (and optionally live web search) to detect broken premises.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string" },
        workspace: { type: "string" },
        live: { type: "boolean", default: false }
      }
    }
  },
  {
    name: "trueground_evidence",
    description:
      "Search local read-only Trueground Format v2 evidence snapshots for prior ground-truth facts and dated citations.",
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        query: { type: "string" },
        limit: { type: "integer", default: 8 }
      }
    }
  }
];

export function handleMcpRequest(msg, { stateDir, evidenceDir = null, defaultCwd = process.cwd(), fakeHandler = null, landscapeTransport = null } = {}) {
  const id = msg?.id ?? null;
  const method = msg?.method;

  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "trueground", version: "1.2.0" }
      }
    };
  }
  if (method === "notifications/initialized" || method === "ping") {
    return id === null ? null : { jsonrpc: "2.0", id, result: {} };
  }
  if (method === "tools/list") {
    return { jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } };
  }
  if (method === "tools/call") {
    const toolName = msg.params?.name;
    const args = msg.params?.arguments || {};

    try {
      const cfg = loadConfig(stateDir);
      const explicitProject = args.project && String(args.project).trim() ? String(args.project).trim() : null;
      let resolvedWorkspace = null;
      if (args.workspace !== undefined && args.workspace !== null && String(args.workspace).trim()) {
        const cand = path.resolve(String(args.workspace).trim());
        if (!fs.existsSync(cand) || !fs.statSync(cand).isDirectory()) {
          throw new TruegroundError("INVALID_WORKSPACE", `Workspace directory does not exist: "${args.workspace}".`, 2);
        }
        resolvedWorkspace = cand;
      }
      const preferDefaultCwd = cfg.setup?.scope === "global" || !cfg.default_workspace;
      if (!resolvedWorkspace && preferDefaultCwd && defaultCwd) {
        const resolvedCwd = path.resolve(defaultCwd);
        const homeLower = path.resolve(os.homedir()).toLowerCase();
        const rootLower = path.parse(resolvedCwd).root.toLowerCase();
        if (resolvedCwd.toLowerCase() !== homeLower && resolvedCwd.toLowerCase() !== rootLower && fs.existsSync(resolvedCwd)) {
          resolvedWorkspace = findWorkspaceRoot(resolvedCwd).root;
        }
      }
      if (!resolvedWorkspace && cfg.default_workspace) {
        resolvedWorkspace = cfg.default_workspace;
      }

      const configuredDefaultProject = cfg.default_project && cfg.default_project !== "default" ? cfg.default_project : null;
      const projectId =
        explicitProject ||
        configuredDefaultProject ||
        (resolvedWorkspace ? deriveProjectIdFromCwd(findWorkspaceRoot(resolvedWorkspace).root) : "default");
      const effEvDir = evidenceDir || cfg.evidence_dir || null;
      let data;

      if (toolName === "trueground_review") {
        const allowModelOverride = cfg.policy?.allow_agent_model_override === true;
        const allowWebOverride = cfg.policy?.allow_agent_web_override === true;
        const webAllowed = cfg.reviewer?.web !== false;
        const revProv = allowModelOverride && args.reviewer_provider ? String(args.reviewer_provider).trim() : null;
        const verProv = allowModelOverride && args.verifier_provider ? String(args.verifier_provider).trim() : null;
        let parsedOverseers = null;
        if (allowModelOverride && Array.isArray(args.overseers) && args.overseers.length > 0) {
          for (const rawOv of args.overseers) {
            if (typeof rawOv !== "string") {
              throw new TruegroundError(
                "INVALID_INPUT",
                "MCP overseers entries must be string specs (e.g. 'codex:gpt-6.3-astra'); object-form endpoint overrides are not permitted via MCP.",
                2
              );
            }
          }
          parsedOverseers = parseOverseerList(args.overseers);
        }
        const ovStrat = allowModelOverride && args.overseer_strategy ? String(args.overseer_strategy).trim() : null;
        if (revProv && (!VALID_PROVIDERS.has(revProv) || revProv === "fake")) {
          throw new TruegroundError("INVALID_PROVIDER", `Unsupported reviewer_provider "${revProv}".`, 2);
        }
        if (verProv === "none" && cfg.verifier?.enabled !== false) {
          throw new TruegroundError(
            "OVERRIDE_FORBIDDEN",
            "Working agents cannot disable an enabled Pass 3 verifier via MCP. Configure verifier.enabled=false as the owner if desired.",
            2
          );
        }
        if (verProv && (!VALID_VERIFIER_PROVIDERS.has(verProv) || verProv === "fake")) {
          throw new TruegroundError("INVALID_PROVIDER", `Unsupported verifier_provider "${verProv}".`, 2);
        }
        if (parsedOverseers) {
          for (const ov of parsedOverseers) {
            if (!VALID_PROVIDERS.has(ov.provider) || ov.provider === "fake") {
              throw new TruegroundError("INVALID_PROVIDER", `Unsupported overseer provider "${ov.provider}".`, 2);
            }
          }
        }
        if (ovStrat && !VALID_OVERSEER_STRATEGIES.has(ovStrat)) {
          throw new TruegroundError("INVALID_INPUT", `Unsupported overseer_strategy "${ovStrat}".`, 2);
        }

        data = runReview({
          stateDir,
          projectId,
          goal: args.goal,
          proposal: args.proposal,
          workItem: args.work_item || "",
          phase: args.phase || "deciding",
          constraints: Array.isArray(args.constraints) ? args.constraints : [],
          workspace: resolvedWorkspace,
          web: webAllowed ? (allowWebOverride && args.web !== undefined ? Boolean(args.web) : null) : false,
          skipBlind: Boolean(args.skip_blind),
          reviewerProvider: revProv,
          reviewerModel: allowModelOverride && args.reviewer_model !== undefined ? args.reviewer_model : null,
          reviewerEffort: allowModelOverride && args.reviewer_effort !== undefined ? args.reviewer_effort : null,
          overseers: parsedOverseers,
          overseerStrategy: ovStrat,
          verifierProvider: verProv,
          verifierModel: allowModelOverride && args.verifier_model !== undefined ? args.verifier_model : null,
          totalTimeoutMs: 390_000,
          evidenceDir: effEvDir,
          fakeHandler,
          landscapeTransport
        });
      } else if (toolName === "trueground_status") {
        const cachedCatalog = readCachedModelCatalog(stateDir);
        const availableProviders = cachedCatalog
          ? Object.fromEntries(
              Object.entries(cachedCatalog.providers)
                .filter(([, v]) => v.available)
                .map(([k, v]) => [k, { recommended: v.recommended, models: v.models.slice(0, 10).map((m) => m.id) }])
            )
          : null;
        const modelSummary = {
          reviewer: { provider: cfg.reviewer.provider, model: cfg.reviewer.model, effort: cfg.reviewer.reasoning_effort, web: cfg.reviewer.web },
          overseers: Array.isArray(cfg.overseers) ? cfg.overseers : [],
          overseer_strategy: cfg.overseer_strategy || "all",
          verifier: { provider: cfg.verifier.provider, model: cfg.verifier.model, enabled: cfg.verifier.enabled !== false },
          allow_agent_model_override: cfg.policy?.allow_agent_model_override === true,
          ...(availableProviders ? { hydrated_providers: availableProviders } : {})
        };
        const landscapeEp = resolveLandscapeEndpoint({
          apiUrl: cfg.landscape?.api_url,
          apiKeyEnv: cfg.landscape?.api_key_env
        });
        const landscapeStatus = {
          enabled: cfg.landscape?.enabled === true,
          api_url: landscapeEp.apiUrl,
          ready: cfg.landscape?.enabled === true ? landscapeEp.ready : false,
          local_evidence_dir: effEvDir
        };
        if (!args.project) {
          const all = listProjects(stateDir);
          const defProj = loadProject(stateDir, projectId);
          data = {
            default_project: projectId,
            models: modelSummary,
            landscape: landscapeStatus,
            projects: all,
            current: defProj
              ? {
                  project_id: defProj.project_id,
                  workspace: defProj.workspace,
                  revision: defProj.revision,
                  savings_totals: defProj.savings_totals || null,
                  ...buildCompactOntologyContext(defProj)
                }
              : null
          };
        } else {
          const proj = loadProject(stateDir, projectId);
          data = proj
            ? {
                project_id: proj.project_id,
                workspace: proj.workspace,
                revision: proj.revision,
                models: modelSummary,
                landscape: landscapeStatus,
                savings_totals: proj.savings_totals || null,
                ...buildCompactOntologyContext(proj),
                latest_review: proj.reviews.length > 0 ? proj.reviews[proj.reviews.length - 1] : null
              }
            : { project_id: projectId, exists: false, models: modelSummary, landscape: landscapeStatus };
        }
      } else if (toolName === "trueground_ontology") {
        const proj = loadProject(stateDir, projectId, { createIfMissing: true, workspace: resolvedWorkspace });
        const sec = args.section || "all";
        if (sec === "axioms") data = { axioms: proj.ontology.axioms.filter((a) => a.status !== "obsolete") };
        else if (sec === "obsolete") data = { obsolete_premises: proj.ontology.axioms.filter((a) => a.status === "obsolete") };
        else if (sec === "hypotheses") data = { hypotheses: proj.ontology.hypotheses };
        else if (sec === "decisions") data = { decisions: proj.ontology.decisions };
        else if (sec === "checks") data = { checks: proj.checks };
        else if (sec === "research") data = { research_notes: proj.research_notes || [] };
        else data = { project_id: proj.project_id, intent: proj.intent, ontology: proj.ontology, checks: proj.checks, research_notes: proj.research_notes || [], usage_totals: proj.usage_totals || null };
      } else if (toolName === "trueground_hypothesis") {
        const requestedStatus = args.status || "open";
        const safeStatus = ["open", "testing", "abandoned"].includes(requestedStatus) ? requestedStatus : "testing";
        const builderEvidence = Array.isArray(args.evidence)
          ? args.evidence.map((e) => (e && typeof e === "object" ? { ...e, origin: "builder_claim" } : e))
          : [];
        const { result } = mutateProject(stateDir, projectId, (doc) =>
          upsertHypothesis(doc, {
            id: args.id || null,
            statement: args.statement,
            subject: args.subject,
            scope: args.scope || "project",
            status: safeStatus,
            confirmIf: args.confirm_if || "",
            falsifyIf: args.falsify_if || "",
            testCriteria: args.test_criteria || "",
            evidence: builderEvidence,
            linkedDecisionIds: Array.isArray(args.linked_decision_ids) ? args.linked_decision_ids : [],
            by: "builder_mcp"
          }),
          { workspace: resolvedWorkspace }
        );
        data = requestedStatus !== safeStatus
          ? { ...result, note: `Recorded as "${safeStatus}". Independent confirmation/falsification happens via trueground_review or owner CLI/UI.` }
          : result;
      } else if (toolName === "trueground_decide") {
        const { result } = mutateProject(stateDir, projectId, (doc) =>
          recordLivingDecision(doc, {
            id: args.id || null,
            title: args.title,
            goal: args.goal,
            choice: args.choice,
            alternatives: Array.isArray(args.alternatives) ? args.alternatives : [],
            premiseIds: Array.isArray(args.premise_ids) ? args.premise_ids : [],
            supportRule: args.support_rule || "all_required",
            wouldReconsiderIf: args.would_reconsider_if,
            nextCheck: args.next_check || "",
            watch: args.watch || null,
            status: "draft",
            ownerApproved: false
          }),
          { workspace: resolvedWorkspace }
        );
        data = { decision: result, note: "Recorded as draft. Owner approves via trueground decide / Owner Console." };
      } else if (toolName === "trueground_check_watches") {
        const liveAllowed = cfg.reviewer?.web !== false;
        data = runDecisionWatches({
          stateDir,
          projectId,
          evidenceDir: effEvDir,
          live: liveAllowed && Boolean(args.live),
          fakeHandler
        });
      } else if (toolName === "trueground_evidence") {
        const lim = Number.isInteger(args.limit) ? args.limit : 8;
        if (cfg.landscape?.enabled === true || landscapeTransport) {
          const lRes = lookupLandscapeEvidence({
            query: args.query,
            config: cfg,
            evidenceDir: effEvDir,
            limit: lim,
            timeoutMs: cfg.landscape?.timeout_ms || 2200,
            transport: landscapeTransport
          });
          const savings = estimateLandscapeSavings({ cardsUsed: lRes.cards.length, latencyMs: lRes.elapsed_ms });
          if (lRes.cards.length > 0) {
            mutateProject(
              stateDir,
              projectId,
              (doc) => accumulateSavingsTotals(doc, { cardsUsed: lRes.cards.length, localHits: lRes.local_hits, hostedHits: lRes.hosted_hits, savings }),
              { workspace: resolvedWorkspace }
            );
          }
          data = {
            domains: lRes.domains,
            matches: lRes.cards,
            sources_used: lRes.sources_used,
            elapsed_ms: lRes.elapsed_ms,
            savings
          };
        } else {
          const localRes = searchLocalEvidence(effEvDir, args.query, { limit: lim });
          const savings = estimateLandscapeSavings({ cardsUsed: localRes.matches.length });
          if (localRes.matches.length > 0) {
            mutateProject(
              stateDir,
              projectId,
              (doc) => accumulateSavingsTotals(doc, { cardsUsed: localRes.matches.length, localHits: localRes.matches.length, hostedHits: 0, savings }),
              { workspace: resolvedWorkspace }
            );
          }
          data = { ...localRes, savings };
        }
      } else {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Unknown tool: ${toolName}` }
        };
      }

      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }]
        }
      };
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [{ type: "text", text: JSON.stringify({ error: err.code || "ERROR", message: err.message }) }]
        }
      };
    }
  }

  if (id === null || id === undefined) {
    return null;
  }
  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${method}` }
  };
}

export function startMcpServer({ stateDir, evidenceDir = null } = {}) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`);
      return;
    }
    const resp = handleMcpRequest(msg, { stateDir, evidenceDir });
    if (resp) {
      process.stdout.write(`${JSON.stringify(resp)}\n`);
    }
  });
}
