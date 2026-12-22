import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "./config.mjs";
import { runReview } from "./review.mjs";
import {
  appendEventLog,
  loadProject,
  mutateProject,
  nowIso,
  resolveStateAndProjectForCwd,
  shortHash
} from "./store.mjs";

const MUTATING_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const EXEC_TOOLS = new Set(["Bash", "bash", "PowerShell", "powershell", "pwsh", "execute_command", "run_command"]);

export function isTrivialReadOnlyCommand(cmd) {
  const s = String(cmd || "").trim();
  if (!s) return true;
  if (/[\r\n|;&><`]|\$\(/.test(s)) return false;
  if (/^git\s+branch\b/i.test(s)) {
    return /^git\s+branch(?:\s+(?:-a|--all|-r|--remotes|-l|--list|--show-current|-v|-vv))*\s*$/i.test(s);
  }
  return /^(pwd|ls(\s|$)|dir(\s|$)|git\s+(status|log|diff|show|rev-parse)\b|cat\s+|head\s+|tail\s+|echo\s+|Get-Location\b|Get-ChildItem\b|Get-Content\b)/i.test(s);
}

export function isSystemWrapperPrompt(text) {
  const s = String(text || "").trim();
  if (!s) return true;
  return /^(<task-notification>|<system-reminder>|<command-message>|<local-command-stdout>|Stop hook feedback:)/i.test(s);
}

export function shouldBypassHooks(cwd = null) {
  if (process.env.TRUEGROUND_INTERNAL_SUBPROCESS === "1" || process.env.STEELMAN_INTERNAL_SUBPROCESS === "1") {
    return "internal_subprocess";
  }
  if (process.env.TRUEGROUND_OFF === "1") return "env_disabled";
  if (cwd) {
    let cur = path.resolve(cwd);
    for (let depth = 0; depth < 6; depth += 1) {
      if (fs.existsSync(path.join(cur, ".trueground-ignore"))) return "ignore_file";
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  return null;
}

function extractTextBlocks(content) {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const blk of content) {
    if (!blk || typeof blk !== "object") continue;
    if (blk.type === "text" && typeof blk.text === "string" && blk.text.trim()) {
      parts.push(blk.text.trim());
    }
  }
  return parts.join("\n").trim();
}

function isPureToolResultMessage(content) {
  if (!Array.isArray(content) || content.length === 0) return false;
  return content.every((blk) => blk && typeof blk === "object" && blk.type === "tool_result");
}

function summarizeToolUse(blk) {
  const name = String(blk.name || "tool");
  const inp = blk.input && typeof blk.input === "object" ? blk.input : {};
  const fullCommand = typeof inp.command === "string" ? inp.command : null;
  const target =
    inp.file_path ||
    inp.path ||
    inp.notebook_path ||
    (fullCommand ? fullCommand.slice(0, 140) : "") ||
    (typeof inp.query === "string" ? inp.query.slice(0, 120) : "");
  const out = { name, target: String(target || "") };
  if (fullCommand !== null) out.fullCommand = fullCommand;
  if (blk.id) out.completed = false;
  return out;
}

export function parseClaudeTranscript(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return { ownerMessages: [], latestUser: "", latestAssistant: "", finalAssistantText: "", latestTurnTools: [], recentExchange: "" };
  }
  let raw;
  try {
    raw = fs.readFileSync(transcriptPath, "utf8");
  } catch {
    return { ownerMessages: [], latestUser: "", latestAssistant: "", finalAssistantText: "", latestTurnTools: [], recentExchange: "" };
  }

  const turns = [];
  let currentAssistant = null;

  const toolById = new Map();
  const flushAssistant = () => {
    if (currentAssistant && (currentAssistant.text || currentAssistant.tools.length > 0)) {
      turns.push(currentAssistant);
    }
    currentAssistant = null;
  };

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.replace(/^\uFEFF/, "").trim();
    if (!trimmed.startsWith("{")) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!obj || obj.isSidechain === true) continue;

    if (obj.type === "user" && obj.message && obj.message.role === "user") {
      if (Array.isArray(obj.message.content)) {
        for (const blk of obj.message.content) {
          if (blk && blk.type === "tool_result" && blk.tool_use_id) {
            const matched = toolById.get(String(blk.tool_use_id));
            if (matched) {
              matched.completed = true;
              if (blk.is_error === true) matched.errored = true;
            }
          }
        }
      }
      if (isPureToolResultMessage(obj.message.content)) continue;
      const text = extractTextBlocks(obj.message.content);
      if (!text || isSystemWrapperPrompt(text)) continue;
      flushAssistant();
      turns.push({ role: "owner", text, tools: [] });
    } else if (obj.type === "assistant" && obj.message && obj.message.role === "assistant") {
      if (!currentAssistant) currentAssistant = { role: "assistant", text: "", finalText: "", tools: [] };
      const text = extractTextBlocks(obj.message.content);
      if (text) {
        currentAssistant.text = currentAssistant.text ? `${currentAssistant.text}\n\n${text}` : text;
        currentAssistant.finalText = text;
      }
      if (Array.isArray(obj.message.content)) {
        for (const blk of obj.message.content) {
          if (blk && blk.type === "tool_use") {
            const summarized = summarizeToolUse(blk);
            if (blk.id) toolById.set(String(blk.id), summarized);
            currentAssistant.tools.push(summarized);
          }
        }
      }
    }
  }
  flushAssistant();

  const ownerMessages = turns.filter((t) => t.role === "owner").map((t) => t.text);
  const assistantTurns = turns.filter((t) => t.role === "assistant");
  const latestUser = ownerMessages.length > 0 ? ownerMessages[ownerMessages.length - 1] : "";
  const latestAstObj = assistantTurns.length > 0 ? assistantTurns[assistantTurns.length - 1] : null;
  const latestAssistant = latestAstObj ? latestAstObj.text : "";
  const finalAssistantText = latestAstObj ? (latestAstObj.finalText || latestAstObj.text) : "";
  const latestTurnTools = latestAstObj ? latestAstObj.tools : [];

  const recentSlice = turns.slice(-6).map((t) => {
    if (t.role === "owner") return `[OWNER]: ${t.text.slice(0, 1200)}`;
    const toolNote =
      t.tools.length > 0
        ? `\n[TOOLS USED]: ${t.tools.slice(0, 15).map((x) => `${x.name}(${x.target})`).join("; ")}`
        : "";
    return `[ASSISTANT]: ${t.text.slice(-2200)}${toolNote}`;
  });

  return {
    ownerMessages,
    latestUser,
    latestAssistant,
    finalAssistantText,
    latestTurnTools,
    recentExchange: recentSlice.join("\n\n")
  };
}

function getSessionMeta(projectDoc, sessionId) {
  const sid = String(sessionId || "default");
  const sessions = projectDoc?.hook_meta?.sessions;
  if (sessions && typeof sessions === "object" && sessions[sid]) return sessions[sid];
  return {};
}

export function evaluateStopSignificance({
  latestUser = "",
  latestAssistant = "",
  latestTurnTools = [],
  projectDoc = null,
  sessionId = "default",
  stopHookActive = false,
  skipBlindDefault = true
}) {
  if (stopHookActive) {
    return { run: false, reason: "stop_hook_active_loop_guard" };
  }
  const ast = String(latestAssistant || "").trim();
  const usr = String(latestUser || "").trim();
  if (!ast && latestTurnTools.length === 0) {
    return { run: false, reason: "empty_turn" };
  }

  const sessMeta = getSessionMeta(projectDoc, sessionId);
  const turnHash = shortHash(
    `${usr.slice(-400)}|${ast.slice(-4000)}|${latestTurnTools
      .map((t) => `${t.name}:${t.fullCommand || t.target}:${t.errored ? "err" : (t.completed === false ? "pending" : "ok")}`)
      .join(",")}`
  );
  if (sessMeta.last_reviewed_hash === turnHash) {
    return { run: false, reason: "already_reviewed_turn", turnHash };
  }

  let latestReviewIdx = -1;
  for (let i = 0; i < latestTurnTools.length; i += 1) {
    const t = latestTurnTools[i];
    if (/trueground_review$/i.test(String(t?.name || ""))) {
      latestReviewIdx = i;
    }
  }
  const isPostReviewMutation = (t) => {
    const name = String(t?.name || "");
    if (MUTATING_TOOLS.has(name)) return true;
    if (EXEC_TOOLS.has(name)) return !isTrivialReadOnlyCommand(t?.fullCommand ?? t?.target);
    if (/^mcp__(?!trueground__)/i.test(name) && /(write|edit|create|update|delete|remove|apply|patch|exec|run|shell|commit|push)/i.test(name)) {
      return true;
    }
    return false;
  };
  if (latestReviewIdx >= 0) {
    const latestRev = latestTurnTools[latestReviewIdx];
    const latestSucceeded = !latestRev?.errored && latestRev?.completed !== false;
    if (latestSucceeded) {
      const postReviewTools = latestTurnTools.slice(latestReviewIdx + 1);
      const postReviewChanged = postReviewTools.some(isPostReviewMutation);
      if (!postReviewChanged) {
        return { run: false, reason: "already_reviewed_via_mcp_this_turn", turnHash };
      }
    }
  }

  const explicitAsk =
    /\b(trueground\s+(this|that|it|my|the|our)|run\s+trueground|ask\s+trueground|challenge\s+(this|that|it|me|my)|audit\s+(this|that|it|my|the)|fact[- ]?check|push\s*back|adversarial\s+review|verify\s+(this|that|whether|my|the))\b/i.test(usr);
  const ownerIntentShift =
    usr.length >= 20 &&
    /\b(my goal|pivot|just for fun|for fun|learn by building|change direction|instead of|don'?t care about|skip .* for now|forget about)\b/i.test(usr);
  const mutatedFiles = latestTurnTools.filter((t) => MUTATING_TOOLS.has(t.name));
  const ranExec = latestTurnTools.filter((t) => EXEC_TOOLS.has(t.name) && !isTrivialReadOnlyCommand(t.fullCommand ?? t.target));
  const hasFailedChecks = (projectDoc?.checks || []).some((c) => c.status === "failed");
  const awaitingRecheck = Boolean(sessMeta.awaiting_recheck);

  const explicitCompletionClaim =
    /\b(ready to (ship|publish|deploy|merge)|all tests pass|100% (pass|passing|coverage|accurate)|published|committed|pushed to|verified and ready)\b/i.test(ast) ||
    ranExec.some((t) => /\bgit\s+(commit|push|tag)\b/i.test(t.target));
  const claimingDone =
    explicitCompletionClaim ||
    /\b(pass(ed|ing)|completed|implemented|shipped|finished|benchmark|results?:)\b/i.test(ast);

  const substantiveAdvice =
    ast.length >= 320 &&
    (/\b(recommend|architecture|design|trade[- ]?off|option|benchmark|pricing|cost|compare|frontier|should use|plan|hypothesis|evidence|because|instead of|vs\.?)\b/i.test(ast) ||
      /\|.+\|.+\|/.test(ast) ||
      /\$\d|\d+(\.\d+)?%/.test(ast));

  if (explicitAsk) {
    return { run: true, phase: claimingDone ? "committing" : "deciding", skipBlind: false, reason: "explicit_owner_ask", turnHash };
  }
  if (explicitCompletionClaim) {
    return { run: true, phase: "committing", skipBlind: skipBlindDefault, reason: "explicit_completion_claim", turnHash };
  }
  if (claimingDone && (mutatedFiles.length > 0 || ranExec.length > 0 || hasFailedChecks)) {
    return { run: true, phase: "committing", skipBlind: skipBlindDefault, reason: "milestone_or_code_completion", turnHash };
  }
  if (mutatedFiles.length > 0 || ranExec.length > 0) {
    return { run: true, phase: "deciding", skipBlind: skipBlindDefault, reason: "workspace_modification_or_exec", turnHash };
  }
  if (substantiveAdvice) {
    return { run: true, phase: "deciding", skipBlind: skipBlindDefault, reason: "substantive_plan_or_claim", turnHash };
  }
  if ((hasFailedChecks || awaitingRecheck) && ast.length >= 120) {
    return { run: true, phase: "committing", skipBlind: skipBlindDefault, reason: "unresolved_failed_checks", turnHash };
  }
  if (ownerIntentShift) {
    return { run: true, phase: "exploring", skipBlind: skipBlindDefault, reason: "owner_intent_shift", turnHash };
  }

  return { run: false, reason: "routine_turn", turnHash };
}

export function handleUserPromptHook(payload = {}, { stateDir = null, now = nowIso } = {}) {
  const cwd = payload.cwd || process.cwd();
  if (shouldBypassHooks(cwd)) return {};
  const prompt = String(payload.prompt || "").trim();
  if (!prompt || isSystemWrapperPrompt(prompt)) return {};

  const sid = String(payload.session_id || "default");
  const resolved = resolveStateAndProjectForCwd(cwd, stateDir, sid, (sd) => loadConfig(sd));
  const cfg = loadConfig(resolved.stateDir);
  if (cfg.hooks?.enabled === false) return {};

  const { doc } = mutateProject(
    resolved.stateDir,
    resolved.projectId,
    (d) => {
      if (!Array.isArray(d.conversation_log)) d.conversation_log = [];
      d.conversation_log.push({
        role: "owner",
        source: "user_prompt_hook",
        text: prompt.slice(0, 4000),
        session_id: sid,
        at: now()
      });
      if (d.conversation_log.length > 80) {
        d.conversation_log = d.conversation_log.slice(-80);
      }
      return d;
    },
    { workspace: resolved.workspace, now }
  );

  const openChallenges = (doc.inbox || []).filter((i) => i.status === "open");
  const failedChecks = (doc.checks || []).filter((c) => c.status === "failed");
  const reconsiderDecs = (doc.ontology?.decisions || []).filter((d) => d.status === "reconsider");
  const activePurposes = doc.intent?.active_purposes || [];
  const lastErr = getSessionMeta(doc, sid).last_error || null;

  if (openChallenges.length === 0 && failedChecks.length === 0 && reconsiderDecs.length === 0 && activePurposes.length === 0 && !lastErr) {
    return {};
  }

  const notes = [];
  if (lastErr) {
    notes.push(`Notice: previous Trueground review did not complete (${lastErr.code}: ${String(lastErr.message || "").slice(0, 120)}).`);
  }
  if (activePurposes.length > 0) {
    notes.push(`Owner goals: ${activePurposes.map((p) => `${p.purpose} ("${p.owner_quote.slice(0, 90)}")`).join("; ")}`);
  }
  if (failedChecks.length > 0) {
    notes.push(`Unresolved failed checks (${failedChecks.length}): ${failedChecks.map((c) => `${c.check_id}: ${c.observed || c.criterion}`).join(" | ").slice(0, 350)}`);
  }
  if (openChallenges.length > 0) {
    notes.push(`Open Trueground alerts (${openChallenges.length}): ${openChallenges.slice(-3).map((i) => `[${i.id}] ${i.title}`).join(" | ").slice(0, 350)}`);
  }
  if (reconsiderDecs.length > 0) {
    notes.push(`Living decisions to reconsider: ${reconsiderDecs.map((d) => `${d.title} (${d.id})`).join(", ")}`);
  }

  return {
    ...(lastErr
      ? {
          systemMessage: `Trueground notice: previous review did not complete (${lastErr.code}: ${String(lastErr.message || "").slice(0, 120)}).`
        }
      : {}),
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      additionalContext: `[Trueground active memory for ${doc.project_id}]\n${notes.join("\n")}`
    }
  };
}

export function formatBlockReason(receipt) {
  const isRetraction = receipt.route === "retracted_by_reviewer";
  const header =
    receipt.route === "nudge_issued"
      ? `[Trueground BLOCK | rev ${receipt.revision} | verified ${receipt.objection?.category || "defect"}]`
      : isRetraction
        ? `[Trueground RETRACTION | rev ${receipt.revision} | prior objection withdrawn]`
        : `[Trueground HOLD | rev ${receipt.revision} | route: ${receipt.route}]`;

  const lines = [header, ""];

  if (receipt.route === "nudge_issued" && receipt.objection && receipt.objection.reason) {
    lines.push(`REQUIRED FIX (${receipt.objection.category || "defect"}): ${receipt.objection.reason}`);
    if (receipt.objection.anchor) lines.push(`ANCHOR: ${receipt.objection.anchor}`);
    const ev = [
      ...(receipt.objection.evidence || []),
      ...(receipt.verifier_result?.verified_evidence || [])
    ].slice(0, 4);
    if (ev.length > 0) {
      lines.push("VERIFIED EVIDENCE:");
      for (const e of ev) {
        lines.push(`- [${e.locator}] "${String(e.quote || "").slice(0, 220)}"`);
      }
    }
    if (receipt.objection.next_check) {
      lines.push(`REQUIRED CHECK BEFORE FINISHING: ${receipt.objection.next_check}`);
    }
  } else {
    lines.push(`REQUIRED ATTENTION: ${receipt.route_reason}`);
  }

  if (receipt.verifier_result && receipt.verifier_result.missed_material_issue && receipt.verifier_missed_substantiated) {
    if (receipt.verifier_result.missed_reason) {
      lines.push(`VERIFIER FINDING (REQUIRED): ${receipt.verifier_result.missed_reason}`);
    }
    const vEv = [
      ...(receipt.verifier_result.verified_evidence || []),
      ...(receipt.verifier_result.counter_evidence || [])
    ].slice(0, 4);
    if (vEv.length > 0 && receipt.route !== "nudge_issued") {
      lines.push("VERIFIED EVIDENCE:");
      for (const e of vEv) {
        lines.push(`- [${e.locator}] "${String(e.quote || "").slice(0, 220)}"`);
      }
    }
  }
  if (receipt.ontology_delta?.checks_failed?.length > 0) {
    lines.push(`UNRESOLVED FAILED CHECKS: ${receipt.ontology_delta.checks_failed.join(", ")}`);
  }
  if (receipt.opportunity) {
    lines.push("");
    lines.push(`OPTIONAL SUGGESTION (non-blocking): ${receipt.opportunity}`);
  }
  lines.push("");
  lines.push("Action: Address the REQUIRED items above (or cite direct counter-evidence) before concluding.");
  return lines.join("\n");
}

export function handleStopHook(payload = {}, { stateDir = null, fakeHandler = null, now = nowIso } = {}) {
  const cwd = payload.cwd || process.cwd();
  if (shouldBypassHooks(cwd)) return {};

  const sid = String(payload.session_id || "default");
  const resolved = resolveStateAndProjectForCwd(cwd, stateDir, sid, (sd) => loadConfig(sd));
  const cfg = loadConfig(resolved.stateDir);
  if (cfg.hooks?.enabled === false) return {};

  const existingDoc = loadProject(resolved.stateDir, resolved.projectId, {
    createIfMissing: true,
    workspace: resolved.workspace,
    now
  });

  const setSessionMeta = (d, patch) => {
    if (!d.hook_meta || typeof d.hook_meta !== "object") d.hook_meta = {};
    if (!d.hook_meta.sessions || typeof d.hook_meta.sessions !== "object") d.hook_meta.sessions = {};
    d.hook_meta.sessions[sid] = { ...(d.hook_meta.sessions[sid] || {}), ...patch };
    const keys = Object.keys(d.hook_meta.sessions);
    if (keys.length > 50) {
      for (const oldK of keys.slice(0, keys.length - 50)) delete d.hook_meta.sessions[oldK];
    }
  };

  if (payload.stop_hook_active === true) {
    mutateProject(
      resolved.stateDir,
      resolved.projectId,
      (d) => setSessionMeta(d, { awaiting_recheck: true }),
      { workspace: resolved.workspace, now }
    );
    return {};
  }

  const parsed = parseClaudeTranscript(payload.transcript_path);
  const authenticatedOwnerPrompts = (existingDoc.conversation_log || [])
    .filter((e) => e.role === "owner" && e.source === "user_prompt_hook" && String(e.session_id || "default") === sid && e.text)
    .map((e) => e.text)
    .slice(-15);
  const latestUser = authenticatedOwnerPrompts[authenticatedOwnerPrompts.length - 1] || parsed.latestUser || "";

  const fallbackAssistant = String(payload.last_assistant_message || payload.assistant_message || "").trim();
  const fullAssistant = parsed.latestAssistant || fallbackAssistant;
  const finalAssistant = parsed.finalAssistantText || fallbackAssistant;

  const sig = evaluateStopSignificance({
    latestUser,
    latestAssistant: finalAssistant || fullAssistant,
    latestTurnTools: parsed.latestTurnTools,
    projectDoc: existingDoc,
    sessionId: sid,
    stopHookActive: Boolean(payload.stop_hook_active),
    skipBlindDefault: cfg.hooks?.skip_blind_on_stop !== false
  });

  if (!sig.run) {
    return {};
  }

  const goalText =
    authenticatedOwnerPrompts.length > 0
      ? `Owner messages in this session:\n${authenticatedOwnerPrompts.slice(-5).map((m, i) => `${i + 1}. ${m.slice(0, 600)}`).join("\n")}`
      : `Help the owner accomplish their goal cleanly in workspace ${resolved.workspace}.`;

  const toolSummary =
    parsed.latestTurnTools.length > 0
      ? `\n\nTools executed this turn:\n${parsed.latestTurnTools.slice(0, 20).map((t) => `- ${t.name}: ${t.target}`).join("\n")}`
      : "";
  const tailBody = fullAssistant.length > 8000 ? `[...earlier turn text truncated...]\n${fullAssistant.slice(-8000)}` : fullAssistant;
  const conclusionSection =
    finalAssistant && finalAssistant !== fullAssistant
      ? `Final assistant conclusion:\n${finalAssistant.slice(-4000)}\n\nRecent turn context:\n${tailBody.slice(-4000)}`
      : `Latest assistant response:\n${tailBody}`;
  const proposalText = `${conclusionSection}${toolSummary}`;

  let receipt;
  try {
    receipt = runReview({
      stateDir: resolved.stateDir,
      projectId: resolved.projectId,
      goal: goalText,
      proposal: proposalText,
      workItem: sig.reason,
      phase: sig.phase,
      workspace: resolved.workspace,
      web: cfg.reviewer?.web !== undefined ? Boolean(cfg.reviewer.web) : true,
      ownerPrompts: authenticatedOwnerPrompts,
      authenticatedOwnerPrompts,
      skipBlind: sig.skipBlind,
      evidenceDir: cfg.evidence_dir || null,
      notify: false,
      timeoutMs: cfg.hooks?.turn_timeout_ms || 180_000,
      totalTimeoutMs: cfg.hooks?.total_timeout_ms || 270_000,
      fakeHandler,
      now
    });
  } catch (err) {
    appendEventLog(resolved.stateDir, resolved.projectId, {
      type: "hook_stop_error",
      session_id: sid,
      error: err.code || "ERROR",
      message: String(err.message || err).slice(0, 240)
    });
    try {
      mutateProject(
        resolved.stateDir,
        resolved.projectId,
        (d) => setSessionMeta(d, { last_error: { code: err.code || "ERROR", message: String(err.message || err).slice(0, 180), at: now() } }),
        { workspace: resolved.workspace, now }
      );
    } catch {
      // Ignore secondary error logging failure.
    }
    return {};
  }

  const requireCommitClear = cfg.hooks?.require_clear_on_commit !== false;
  const verifierMissedSubstantiated = Boolean(receipt.verifier_missed_substantiated);
  const shouldBlock =
    receipt.route === "nudge_issued" ||
    (Boolean(cfg.hooks?.block_on_minor) && receipt.route === "audit_only" && receipt.verdict === "challenge") ||
    (requireCommitClear &&
      receipt.route !== "retracted_by_reviewer" &&
      sig.phase === "committing" &&
      receipt.clearance_eligible !== true &&
      ((receipt.ontology_delta?.checks_failed?.length || 0) > 0 || verifierMissedSubstantiated)) ||
    verifierMissedSubstantiated;

  mutateProject(
    resolved.stateDir,
    resolved.projectId,
    (d) =>
      setSessionMeta(d, {
        last_reviewed_hash: sig.turnHash,
        awaiting_recheck: false,
        last_error: receipt.verifier_error || null,
        ...(shouldBlock ? { last_block_at: now() } : {})
      }),
    { workspace: resolved.workspace, now }
  );

  if (shouldBlock) {
    return {
      decision: "block",
      reason: formatBlockReason(receipt)
    };
  }
  return {};
}
