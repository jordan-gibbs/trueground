import fs from "node:fs";
import path from "node:path";
import { VALID_HOOK_LEVELS, loadConfig } from "./config.mjs";
import { runPass0Triage, runReview } from "./review.mjs";
import {
  appendEventLog,
  loadProject,
  mutateProject,
  nowIso,
  resolveStateAndProjectForCwd,
  shortHash
} from "./store.mjs";

const MUTATING_TOOLS = new Set([
  "Write", "Edit", "MultiEdit", "NotebookEdit",
  "write_file", "edit_file", "write_to_file", "replace_file_content", "multi_replace_file_content"
]);
const EXEC_TOOLS = new Set(["Bash", "bash", "PowerShell", "powershell", "pwsh", "execute_command", "run_command"]);

const ENV_VAR_VALUE_RE = /^(?:\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|\$env:[A-Za-z_][A-Za-z0-9_]*|%[A-Za-z_][A-Za-z0-9_]*%|<[^>]+>|\.{2,})$/;

const SECRET_RULES = [
  {
    kind: "bearer_token",
    re: /\b(Bearer\s+)(["']?)([A-Za-z0-9._~+/=-]{14,})\2/gi,
    replace: (m, prefix, quote, val) => (ENV_VAR_VALUE_RE.test(val) ? m : `${prefix}${quote}[REDACTED_SECRET:bearer_token]${quote}`)
  },
  {
    kind: "provider_api_key",
    re: /\b(sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{14,}|tg_(?:live|test)_[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{12,})\b/g,
    replace: () => "[REDACTED_SECRET:provider_api_key]"
  },
  {
    kind: "inline_api_key_assignment",
    re: /\b([A-Z0-9_]*(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|SECRET_KEY|BEARER_TOKEN|PRIVATE_KEY)\s*=\s*)(["']?)([^\s"'`;&|]{12,})\2/g,
    replace: (m, prefix, quote, val) => (ENV_VAR_VALUE_RE.test(val) ? m : `${prefix}${quote}[REDACTED_SECRET:inline_api_key]${quote}`)
  },
  {
    kind: "cli_secret_flag",
    re: /(--(?:api-key|token|secret|auth-token|bearer)\s+)(["']?)([^\s"'`;&|]{14,})\2/gi,
    replace: (m, prefix, quote, val) => (ENV_VAR_VALUE_RE.test(val) ? m : `${prefix}${quote}[REDACTED_SECRET:cli_secret_flag]${quote}`)
  }
];

export function redactSensitiveText(text) {
  let out = String(text || "");
  if (!out) return { text: "", findings: [] };
  const findings = new Set();
  for (const rule of SECRET_RULES) {
    out = out.replace(rule.re, (...args) => {
      const rep = rule.replace(...args);
      if (rep !== args[0]) findings.add(rule.kind);
      return rep;
    });
  }
  return { text: out, findings: Array.from(findings) };
}

function extractToolResultText(content) {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const blk of content) {
    if (!blk || typeof blk !== "object") continue;
    if (typeof blk.text === "string" && blk.text.trim()) parts.push(blk.text.trim());
    else if (typeof blk.content === "string" && blk.content.trim()) parts.push(blk.content.trim());
  }
  return parts.join("\n").trim();
}

function resolveHookHost(payload = {}, explicitHost = null) {
  if (explicitHost) return String(explicitHost).trim().toLowerCase();
  const camelEv = String(payload?.hookEventName || "").trim();
  if (camelEv === "PreInvocation" || camelEv === "PostInvocation" || camelEv === "SessionStart" || camelEv === "Stop") {
    return "antigravity";
  }
  if (
    payload?.conversationId !== undefined ||
    Array.isArray(payload?.workspacePaths) ||
    payload?.transcriptPath !== undefined ||
    payload?.lastUserInput !== undefined
  ) {
    return "antigravity";
  }
  const ev = String(payload?.hook_event_name || payload?.event || "").trim();
  if (ev === "BeforeAgent" || ev === "AfterAgent") return "gemini";
  if (ev === "beforeSubmitPrompt" || ev === "stop") return "cursor";
  if (payload?.prompt_response !== undefined) return "gemini";
  if (payload?.conversation_id !== undefined || Array.isArray(payload?.workspace_roots)) return "cursor";
  return "claude";
}

function resolvePayloadCwd(payload = {}) {
  if (typeof payload?.cwd === "string" && payload.cwd.trim()) return payload.cwd.trim();
  if (Array.isArray(payload?.workspacePaths) && typeof payload.workspacePaths[0] === "string" && payload.workspacePaths[0].trim()) {
    return payload.workspacePaths[0].trim();
  }
  if (Array.isArray(payload?.workspace_roots) && typeof payload.workspace_roots[0] === "string" && payload.workspace_roots[0].trim()) {
    return payload.workspace_roots[0].trim();
  }
  return process.cwd();
}

function resolvePayloadSessionId(payload = {}) {
  return String(payload?.session_id || payload?.conversation_id || payload?.conversationId || payload?.turn_id || "default");
}

function extractAntigravityUserText(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  const m = s.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  return (m ? m[1] : s).trim();
}

export function parseSessionLevelDirective(prompt) {
  const raw = String(prompt || "").trim();
  if (!raw || raw.length > 80 || raw.includes("?")) return null;
  const clean = raw.replace(/[.!]+$/, "").trim();
  if (/^(?:\/?trueground\s+(?:off|mute|pause|disable)|(?:turn\s+off|mute|pause|disable)\s+trueground)$/i.test(clean)) {
    return "off";
  }
  if (/^(?:\/?trueground\s+(?:low|quiet|chill|light)|(?:turn|dial)\s+trueground\s+down)$/i.test(clean)) {
    return "low";
  }
  if (/^(?:\/?trueground\s+(?:normal|on|unmute|resume|enable|default)|(?:turn\s+on|unmute|resume|enable)\s+trueground|turn\s+trueground\s+(?:back\s+)?up)$/i.test(clean)) {
    return "normal";
  }
  return null;
}

function readTranscriptHead(transcriptPath, maxBytes = 32_768) {
  const fd = fs.openSync(transcriptPath, "r");
  try {
    const buf = Buffer.alloc(maxBytes);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

export function detectSubagentSession({
  payload = {},
  hookHost = "claude",
  transcriptPath = null,
  parsed = null,
  authenticatedOwnerPrompts = [],
  inlinePrompt = ""
} = {}) {
  const evName = String(payload?.hook_event_name || payload?.hookEventName || "").trim().toLowerCase();
  if (evName === "subagentstop" || evName === "subagentstart") {
    return { isSubagent: true, reason: "subagent_hook_event" };
  }
  if (
    payload?.agent_id ||
    payload?.agentId ||
    payload?.agent_transcript_path ||
    payload?.agentTranscriptPath ||
    payload?.is_subagent === true ||
    payload?.isSubagent === true ||
    payload?.parent_session_id ||
    payload?.parentSessionId ||
    payload?.parent_conversation_id ||
    payload?.parentConversationId
  ) {
    return { isSubagent: true, reason: "explicit_subagent_payload" };
  }

  // Fail-open positive heuristic for Antigravity subagents: require readable transcript head
  // starting with a parent-dispatched SYSTEM_MESSAGE and zero explicit owner input.
  if (hookHost === "antigravity") {
    if (String(inlinePrompt || "").trim()) return { isSubagent: false, reason: "has_inline_owner_prompt" };
    if (Array.isArray(authenticatedOwnerPrompts) && authenticatedOwnerPrompts.length > 0) {
      return { isSubagent: false, reason: "has_authenticated_owner_prompt" };
    }
    if (parsed && Array.isArray(parsed.ownerMessages) && parsed.ownerMessages.length > 0) {
      return { isSubagent: false, reason: "has_transcript_owner_messages" };
    }
    if (!transcriptPath || !fs.existsSync(transcriptPath)) {
      return { isSubagent: false, reason: "ambiguous_missing_transcript" };
    }
    try {
      const head = readTranscriptHead(transcriptPath, 32_768);
      if (/"type"\s*:\s*"USER_INPUT"/.test(head) && /"source"\s*:\s*"USER_EXPLICIT"/.test(head)) {
        return { isSubagent: false, reason: "head_has_explicit_user" };
      }
      for (const line of head.split(/\r?\n/)) {
        const trimmed = line.replace(/^\uFEFF/, "").trim();
        if (!trimmed.startsWith("{")) continue;
        let firstObj;
        try {
          firstObj = JSON.parse(trimmed);
        } catch {
          break;
        }
        if (
          firstObj &&
          firstObj.type === "SYSTEM_MESSAGE" &&
          firstObj.source === "SYSTEM" &&
          typeof firstObj.content === "string" &&
          /\[Message\]\s+timestamp=.*?\bsender=/i.test(firstObj.content)
        ) {
          return { isSubagent: true, reason: "antigravity_parent_dispatched_transcript" };
        }
        break;
      }
    } catch {
      return { isSubagent: false, reason: "ambiguous_unreadable_transcript" };
    }
  }

  return { isSubagent: false, reason: "main_or_ambiguous_session" };
}

const AUTOMATED_PROMPT_RE = /^(?:<scheduled-task\b|This\s+is\s+an\s+automated\s+run\s+of\s+a\s+scheduled\s+task\b|Run\s+the\s+[^\n]{1,80}\s+skill\s+now,?\s*headless\b|You\s+are\s+running\s+an\s+automated\b|Scheduled\s+task:|Cron\s+job:|\[automated\]|\[cron\])/i;

/**
 * Fail-open detector for scheduled/headless cron automation prompts so recurring
 * background jobs do not burn review tokens or create orphan session files.
 * Normal interactive prompts always return isAutomated=false.
 */
export function detectAutomatedSession({ payload = {}, parsed = null, inlinePrompt = "" } = {}) {
  const inline = String(inlinePrompt || "").trim();
  const parsedOwners = parsed && Array.isArray(parsed.ownerMessages) ? parsed.ownerMessages : [];
  const firstOwner = parsedOwners.length > 0 ? String(parsedOwners[0] || "").trim() : "";
  const latestOwner = String(
    inline ||
      parsed?.latestUser ||
      (parsedOwners.length > 0 ? parsedOwners[parsedOwners.length - 1] : "") ||
      ""
  ).trim();
  if (latestOwner && isExplicitTruegroundAsk(latestOwner)) {
    return { isAutomated: false, reason: "explicit_trueground_ask" };
  }
  if (
    payload?.automated === true ||
    payload?.is_cron === true ||
    String(payload?.trigger || "").toLowerCase() === "cron" ||
    String(payload?.source || "").toLowerCase() === "cron"
  ) {
    return { isAutomated: true, reason: "payload_automated_flag" };
  }
  const candidate = firstOwner || inline;
  if (candidate && AUTOMATED_PROMPT_RE.test(candidate)) {
    return { isAutomated: true, reason: "automated_cron_prompt" };
  }
  return { isAutomated: false, reason: "interactive_session" };
}

export function isExplicitTruegroundAsk(text) {
  const s = String(text || "").replace(/[\u2018\u2019]/g, "'").trim();
  if (!s) return false;
  const triggerRe = /\b(trueground\s+(?:this|that|it|my|the|our)|run\s+trueground|ask\s+trueground)\b/i;
  const m = triggerRe.exec(s);
  if (!m) return false;
  const before = s.slice(0, m.index).toLowerCase();
  const clauseBefore = before.split(/[.!?\n;]/).pop() || "";
  if (/\b(?:don'?t|do\s+not|never|not|stop|avoid|skip|without|no\s+need\s+to|refuse\s+to)\s+(?:ever\s+|please\s+|even\s+|automatically\s+)?(?:running\s+|asking\s+|calling\s+|using\s+)?$/i.test(clauseBefore.trim())) {
    return false;
  }
  if (/\b(?:don'?t|do\s+not|never|stop)\b[^.!?\n;]{0,24}$/i.test(clauseBefore)) {
    return false;
  }
  if (/^\s*(?:how|why|when|where|what|does|do|is|are|should\s+i|would\s+i)\b/i.test(s)) {
    return false;
  }
  if (/\b(?:how\s+(?:do|to|can|would)|what\s+happens\s+(?:if|when)|why\s+(?:does|did|would))\b[^.!?\n;]{0,24}$/i.test(clauseBefore)) {
    return false;
  }
  if (/\b(?:explain|tell\s+me|describe|show\s+me|wonder(?:ing)?|curious)\b[^.!?\n;]{0,30}\b(?:how|when|why|whether|what)\b/i.test(clauseBefore)) {
    return false;
  }
  return true;
}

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
  const cmdRedacted = fullCommand !== null ? redactSensitiveText(fullCommand) : null;
  const target =
    inp.file_path ||
    inp.path ||
    inp.notebook_path ||
    (cmdRedacted ? cmdRedacted.text.slice(0, 220) : "") ||
    (typeof inp.query === "string" ? inp.query.slice(0, 120) : "");
  const out = { name, target: String(target || "") };
  if (fullCommand !== null) {
    out.fullCommand = fullCommand;
    out.commandRedacted = cmdRedacted.text;
    if (cmdRedacted.findings.length > 0) out.secretFindings = cmdRedacted.findings;
  }
  if (blk.id) out.completed = false;
  return out;
}

function decodeAgArg(val) {
  if (typeof val !== "string") return val;
  const t = val.trim();
  if ((t.startsWith("\"") && t.endsWith("\"")) || (t.startsWith("{") && t.endsWith("}")) || (t.startsWith("[") && t.endsWith("]"))) {
    try {
      return JSON.parse(t);
    } catch {
      return val;
    }
  }
  return val;
}

function readTranscriptTail(transcriptPath, maxBytes = 2_000_000) {
  const st = fs.statSync(transcriptPath);
  if (st.size <= maxBytes) return fs.readFileSync(transcriptPath, "utf8");
  const fd = fs.openSync(transcriptPath, "r");
  try {
    const start = st.size - maxBytes;
    const buf = Buffer.alloc(maxBytes);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, start);
    const text = buf.subarray(0, bytesRead).toString("utf8");
    const firstNl = text.indexOf("\n");
    return firstNl >= 0 ? text.slice(firstNl + 1) : text;
  } finally {
    fs.closeSync(fd);
  }
}

export function parseAntigravityTranscript(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return { ownerMessages: [], latestUser: "", latestAssistant: "", finalAssistantText: "", latestTurnTools: [], recentExchange: "" };
  }
  let raw;
  try {
    raw = readTranscriptTail(transcriptPath);
  } catch {
    return { ownerMessages: [], latestUser: "", latestAssistant: "", finalAssistantText: "", latestTurnTools: [], recentExchange: "" };
  }

  const turns = [];
  let currentAssistant = null;
  let pendingTools = [];

  const flushAssistant = () => {
    if (currentAssistant && (currentAssistant.text || currentAssistant.tools.length > 0)) {
      turns.push(currentAssistant);
    }
    currentAssistant = null;
    pendingTools = [];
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
    if (!obj || typeof obj !== "object") continue;

    if (obj.type === "USER_INPUT" && obj.source === "USER_EXPLICIT") {
      const text = extractAntigravityUserText(obj.content);
      if (!text || isSystemWrapperPrompt(text)) continue;
      flushAssistant();
      turns.push({ role: "owner", text, tools: [] });
    } else if (obj.type === "PLANNER_RESPONSE" && obj.source === "MODEL") {
      if (!currentAssistant) currentAssistant = { role: "assistant", text: "", finalText: "", tools: [] };
      const text = typeof obj.content === "string" ? obj.content.trim() : "";
      if (text) {
        currentAssistant.text = currentAssistant.text ? `${currentAssistant.text}\n\n${text}` : text;
        currentAssistant.finalText = text;
      }
      if (Array.isArray(obj.tool_calls)) {
        for (const tc of obj.tool_calls) {
          if (!tc || typeof tc !== "object") continue;
          const rawName = String(tc.name || "tool");
          const rawArgs = tc.args && typeof tc.args === "object" ? tc.args : {};
          const decodedArgs = {};
          for (const [k, v] of Object.entries(rawArgs)) decodedArgs[k] = decodeAgArg(v);
          let effectiveName = rawName;
          if (rawName === "call_mcp_tool" && typeof decodedArgs.ToolName === "string") {
            const srv = typeof decodedArgs.ServerName === "string" ? decodedArgs.ServerName : "";
            effectiveName = srv ? `mcp__${srv}__${decodedArgs.ToolName}` : decodedArgs.ToolName;
          }
          const fullCommand =
            typeof decodedArgs.CommandLine === "string"
              ? decodedArgs.CommandLine
              : (typeof decodedArgs.command === "string" ? decodedArgs.command : null);
          const cmdRedacted = fullCommand !== null ? redactSensitiveText(fullCommand) : null;
          const target =
            decodedArgs.Path ||
            decodedArgs.TargetFile ||
            decodedArgs.AbsolutePath ||
            decodedArgs.file_path ||
            decodedArgs.path ||
            (cmdRedacted ? cmdRedacted.text.slice(0, 220) : "") ||
            (typeof decodedArgs.query === "string" ? decodedArgs.query.slice(0, 120) : "");
          const summarized = { name: effectiveName, target: String(target || ""), completed: false };
          if (fullCommand !== null) {
            summarized.fullCommand = fullCommand;
            summarized.commandRedacted = cmdRedacted.text;
            if (cmdRedacted.findings.length > 0) summarized.secretFindings = cmdRedacted.findings;
          }
          currentAssistant.tools.push(summarized);
          pendingTools.push(summarized);
        }
      }
    } else if (obj.type === "GENERIC" && pendingTools.length > 0) {
      const matched = pendingTools.shift();
      if (matched) {
        matched.completed = obj.status !== "RUNNING";
        if (obj.status === "ERROR" || (Number.isInteger(obj.exit_code) && obj.exit_code !== 0)) {
          matched.errored = true;
        }
        const rawOut = typeof obj.content === "string"
          ? obj.content.replace(/^(?:Created At:[^\n]*\n)?(?:Completed At:[^\n]*\n)?/i, "").trim()
          : "";
        if (rawOut) {
          const red = redactSensitiveText(rawOut.replace(/\s+/g, " ").trim());
          matched.outputPreview = red.text.slice(0, 320);
          if (red.findings.length > 0) matched.outputSecretFindings = red.findings;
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

export function parseClaudeTranscript(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return { ownerMessages: [], latestUser: "", latestAssistant: "", finalAssistantText: "", latestTurnTools: [], recentExchange: "" };
  }
  let raw;
  try {
    raw = readTranscriptTail(transcriptPath);
  } catch {
    return { ownerMessages: [], latestUser: "", latestAssistant: "", finalAssistantText: "", latestTurnTools: [], recentExchange: "" };
  }
  if (/"type"\s*:\s*"(?:PLANNER_RESPONSE|USER_INPUT)"/.test(raw)) {
    return parseAntigravityTranscript(transcriptPath);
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
              const rawOut = extractToolResultText(blk.content);
              if (rawOut) {
                const red = redactSensitiveText(rawOut.replace(/\s+/g, " ").trim());
                matched.outputPreview = red.text.slice(0, 320);
                if (red.findings.length > 0) {
                  matched.outputSecretFindings = red.findings;
                }
              }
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
  skipBlindDefault = true,
  level = "normal",
  lowEveryNTurns = 5,
  lowIntervalMinutes = 15,
  nowMs = Date.now()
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
  const rawLevel = String(level || "normal").trim().toLowerCase();
  const effLevel = VALID_HOOK_LEVELS.has(rawLevel) ? rawLevel : "normal";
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

  const isExploratoryQuestion = (text) => {
    const t = String(text || "").trim();
    if (!t.endsWith("?")) return false;
    return /^(?:what if|could we|would it|just exploring|just wondering|thinking out loud|hypothetically|curious[,:]|should we think about|how does|what are the)\b/i.test(t);
  };
  const isPureClarifyingQuestion = (text) => {
    const t = String(text || "").trim();
    if (!t || !t.endsWith("?")) return false;
    const hasAffirmativeLead = /^(?:100%(?=$|[\s,.!?;:])|(?:yes|yeah|yep|yup|agreed|agree|definitely|absolutely|do it|go for it|ship it|kill it|scrap it|shelve it|abandon it|pivot|launch)\b)/i.test(t);
    return !hasAffirmativeLead && t.length < 180 && !/[.!]\s+\S/.test(t.slice(0, -1));
  };
  const directionalDecisionCall = (text) =>
    /\b(kill\s+(?:it|this|the\b)|scrap\s+(?:it|this|the\b)|shelve\s+(?:it|this|the\b)|abandon\s+(?:it|this|the\b)|dead on arrival|doa|pivot(?!\s+table)\b|launch\s+(?:at\s+(?:\$|€|£)?\d+(?:,\d{3})*(?:\.\d+)?\b|it\b|this\b|now\b|today\b|publicly\b|on\s+(?:hn|hacker\s+news|product\s+hunt|x|twitter|reddit)\b)|ship\s+(?:it|this|now)\b|price\s+(?:it|this)\s+at\b|charge\s+(?:\$|€|£)?\d+(?:,\d{3})*(?:\.\d+)?\b|raise\s+prices?|cut\s+prices?|drop\s+(?:it|this|the\s+(?:price|plan|pitch|feature|tier|idea|project))|monetiz\w+|paywall|free\s+tier|paid\s+tier|subscription|enterprise\s+tier|commit\s+to\b|double\s+down\b|write\s+(?:it|this)\s+off|pull\s+the\s+plug)\b/i.test(text) ||
    /(?:\$|€|£)\d+(?:,\d{3})*(?:\.\d+)?(?:\s*(?:\/|\s+per\s+)\s*(?:mo|month|yr|year|seat|user|1k|m|query|token))?/i.test(text) ||
    /\b\d+(?:,\d{3})*(?:\.\d+)?\s*(?:(?:usd|dollars?|bucks?)\b|(?:\/|\s+per\s+)(?:mo|month|yr|year|seat|user)\b)/i.test(text);
  const shortAssentReply = (text) =>
    /^(?:100%(?=$|[\s,.!?;:])|(?:yes|yeah|yep|yup|agreed|agree|i\s+agree|i'?m\s+in|approved?|confirmed|lgtm|definitely|absolutely|totally|for sure|sounds good|do it|do that|go for it|go ahead|let'?s\s+(?:do it|go)|ship it|makes sense|spot on|right call|good call)\b)/i.test(String(text || "").trim());

  const explicitTruegroundAsk = isExplicitTruegroundAsk(usr);
  const explicitAsk =
    explicitTruegroundAsk ||
    /\b(challenge\s+(this|that|it|me|my)|audit\s+(this|that|it|my|the)|fact[- ]?check|push\s*back|adversarial\s+review|verify\s+(this|that|whether|my|the))\b/i.test(usr);
  const explicitPivotOrAbandon =
    !isExploratoryQuestion(usr) &&
    /\b(my goal|pivot(?!\s+table)\b|change direction|scrap\s+(?:it|this|the\b)|kill\s+(?:it|this|the\b)|shelve\s+(?:it|this|the\b)|abandon\s+(?:it|this|the\b)|dead on arrival|doa|start over|just for fun|learn by building|don'?t care about|skip\s+.+\s+for now|forget about)\b/i.test(usr);
  const ownerIntentShift =
    explicitPivotOrAbandon ||
    (usr.length >= 20 &&
      !isExploratoryQuestion(usr) &&
      /\b(for fun|instead of)\b/i.test(usr) &&
      !/^\s*(what|how|why|can you explain|could you explain)\b/i.test(usr));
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
    ast.length >= 200 &&
    (/\b(recommend|architecture|design|trade[- ]?off|option|benchmark|pricing|cost|compare|frontier|should use|plan|hypothesis|evidence|because|instead of|vs\.?|business|market|monetiz\w*|positioning|distribution|launch|startup|moat|buyer|customer|willingness to pay|wedge)\b/i.test(ast) ||
      /\|.+\|.+\|/.test(ast) ||
      /\$\d|\d+(\.\d+)?%/.test(ast));

  const shortDecisionOrEndorsement =
    !isPureClarifyingQuestion(ast) &&
    (directionalDecisionCall(ast) || (directionalDecisionCall(usr) && shortAssentReply(ast)));

  let baseSig = null;
  if (explicitAsk) {
    baseSig = { run: true, phase: claimingDone ? "committing" : "deciding", skipBlind: false, reason: "explicit_owner_ask", turnHash };
  } else if (explicitCompletionClaim) {
    baseSig = { run: true, phase: "committing", skipBlind: skipBlindDefault, reason: "explicit_completion_claim", turnHash };
  } else if (claimingDone && (mutatedFiles.length > 0 || ranExec.length > 0 || hasFailedChecks)) {
    baseSig = { run: true, phase: "committing", skipBlind: skipBlindDefault, reason: "milestone_or_code_completion", turnHash };
  } else if (mutatedFiles.length > 0 || ranExec.length > 0) {
    baseSig = { run: true, phase: "deciding", skipBlind: skipBlindDefault, reason: "workspace_modification_or_exec", turnHash };
  } else if (substantiveAdvice) {
    baseSig = { run: true, phase: "deciding", skipBlind: skipBlindDefault, reason: "substantive_plan_or_claim", turnHash };
  } else if (shortDecisionOrEndorsement) {
    baseSig = { run: true, phase: "deciding", skipBlind: skipBlindDefault, reason: "short_decision_or_endorsement", turnHash };
  } else if ((hasFailedChecks || awaitingRecheck) && ast.length >= 120) {
    baseSig = { run: true, phase: "committing", skipBlind: skipBlindDefault, reason: "unresolved_failed_checks", turnHash };
  } else if (ownerIntentShift) {
    baseSig = { run: true, phase: "deciding", skipBlind: skipBlindDefault, reason: "owner_intent_shift", turnHash };
  }

  if (!baseSig) {
    return { run: false, reason: "routine_turn", turnHash };
  }

  if (effLevel === "off") {
    if (explicitTruegroundAsk) return baseSig;
    return { run: false, reason: "session_level_off", turnHash };
  }

  if (effLevel === "low") {
    if (baseSig.reason === "explicit_owner_ask" || baseSig.reason === "explicit_completion_claim") {
      return baseSig;
    }
    const maxTurns = Number.isFinite(Number(lowEveryNTurns)) ? Math.max(0, Number(lowEveryNTurns)) : 5;
    const maxMins = Number.isFinite(Number(lowIntervalMinutes)) ? Math.max(0, Number(lowIntervalMinutes)) : 15;
    const prevSkipped = Number(sessMeta.low_skipped_turns || 0);
    const nextCount = prevSkipped + 1;
    const anchorIso = sessMeta.last_review_at || sessMeta.low_window_started_at || null;
    const anchorMs = anchorIso ? Date.parse(anchorIso) : 0;
    const turnDue = maxTurns > 0 && nextCount >= maxTurns;
    const timeDue = maxMins > 0 && anchorMs > 0 && (nowMs - anchorMs) >= maxMins * 60_000;
    if (turnDue || timeDue) {
      return {
        ...baseSig,
        reason: timeDue && !turnDue ? "low_cadence_time_drift" : "low_cadence_turn_drift",
        underlyingReason: baseSig.reason
      };
    }
    return { run: false, reason: "low_cadence_deferred", countForCadence: true, underlyingReason: baseSig.reason, turnHash };
  }

  return baseSig;
}

export function handleUserPromptHook(payload = {}, { stateDir = null, host = null, now = nowIso } = {}) {
  const hookHost = resolveHookHost(payload, host);
  if (hookHost === "antigravity" && Number(payload?.invocationNum || 0) > 0) {
    return {};
  }
  const cwd = resolvePayloadCwd(payload);
  if (shouldBypassHooks(cwd)) return hookHost === "cursor" ? { continue: true } : {};
  const rawPrompt = hookHost === "antigravity"
    ? extractAntigravityUserText(payload.prompt || payload.lastUserInput || "")
    : String(payload.prompt || "").trim();
  const prompt = rawPrompt.trim();
  if (!prompt || isSystemWrapperPrompt(prompt)) return hookHost === "cursor" ? { continue: true } : {};

  const preCfg = loadConfig(stateDir || null, { cwd: stateDir ? null : cwd });
  if (preCfg.hooks?.enabled === false) return hookHost === "cursor" ? { continue: true } : {};
  if (preCfg.hooks?.skip_subagents !== false && detectSubagentSession({ payload, hookHost, inlinePrompt: prompt }).isSubagent) {
    return hookHost === "cursor" ? { continue: true } : {};
  }
  if (preCfg.hooks?.skip_automated !== false && detectAutomatedSession({ payload, inlinePrompt: prompt }).isAutomated) {
    return hookHost === "cursor" ? { continue: true } : {};
  }

  const sid = resolvePayloadSessionId(payload);
  const resolved = resolveStateAndProjectForCwd(cwd, stateDir, sid, (sd) => loadConfig(sd));
  const cfg = loadConfig(resolved.stateDir);
  if (cfg.hooks?.enabled === false) return hookHost === "cursor" ? { continue: true } : {};

  const levelDirective = parseSessionLevelDirective(prompt);
  const directiveHash = levelDirective ? shortHash(prompt.slice(-500)) : null;

  let pendingOpp = null;
  let pendingPartial = null;
  const { doc } = mutateProject(
    resolved.stateDir,
    resolved.projectId,
    (d) => {
      if (!Array.isArray(d.conversation_log)) d.conversation_log = [];
      const clipped = prompt.slice(0, 4000);
      const lastEntry = d.conversation_log[d.conversation_log.length - 1];
      const duplicatePrompt =
        lastEntry &&
        lastEntry.role === "owner" &&
        lastEntry.source === "user_prompt_hook" &&
        String(lastEntry.session_id || "default") === sid &&
        lastEntry.text === clipped;
      if (!duplicatePrompt && !levelDirective) {
        d.conversation_log.push({
          role: "owner",
          source: "user_prompt_hook",
          text: clipped,
          session_id: sid,
          at: now()
        });
      }
      if (d.conversation_log.length > 80) {
        d.conversation_log = d.conversation_log.slice(-80);
      }
      if (!d.hook_meta || typeof d.hook_meta !== "object") d.hook_meta = {};
      if (!d.hook_meta.sessions || typeof d.hook_meta.sessions !== "object") d.hook_meta.sessions = {};
      if (levelDirective) {
        d.hook_meta.sessions[sid] = {
          ...(d.hook_meta.sessions[sid] || {}),
          level: levelDirective,
          low_skipped_turns: 0,
          low_window_started_at: now(),
          last_directive_prompt_hash: directiveHash,
          consecutive_blocks: 0
        };
      } else if (d.hook_meta.sessions[sid]) {
        d.hook_meta.sessions[sid].consecutive_blocks = 0;
        if (d.hook_meta.sessions[sid].pending_opportunity) {
          pendingOpp = d.hook_meta.sessions[sid].pending_opportunity;
          d.hook_meta.sessions[sid].pending_opportunity = null;
        }
        if (d.hook_meta.sessions[sid].pending_partial) {
          pendingPartial = d.hook_meta.sessions[sid].pending_partial;
          d.hook_meta.sessions[sid].pending_partial = null;
        }
      }
      return d;
    },
    { workspace: resolved.workspace, now }
  );

  const sessMeta = getSessionMeta(doc, sid);
  const rawLevel = String(sessMeta.level || cfg.hooks?.default_level || "normal").trim().toLowerCase();
  const effectiveLevel = VALID_HOOK_LEVELS.has(rawLevel) ? rawLevel : "normal";

  if (levelDirective) {
    const lowTurns = Number.isFinite(Number(cfg.hooks?.low_every_n_turns)) ? Number(cfg.hooks.low_every_n_turns) : 5;
    const lowMins = Number.isFinite(Number(cfg.hooks?.low_interval_minutes)) ? Number(cfg.hooks.low_interval_minutes) : 15;
    const desc =
      levelDirective === "off"
        ? `off (automatic reviews muted for this chat; say "trueground normal", "trueground low", or "trueground this" anytime)`
        : levelDirective === "low"
          ? `low (reviews on explicit asks, ship/commit claims, or every ${lowTurns} significant turns / ${lowMins} min)`
          : "normal (active oversight on significant turns)";
    const directiveMsg = `[Trueground mode for this chat set to: ${desc}. Acknowledge briefly to the user.]`;
    if (hookHost === "antigravity") {
      return { injectSteps: [{ systemMessage: { systemMessage: directiveMsg } }] };
    }
    if (hookHost === "cursor") {
      return { continue: true, agent_message: directiveMsg };
    }
    if (hookHost === "gemini") {
      return { hookSpecificOutput: { hookEventName: "BeforeAgent", additionalContext: directiveMsg } };
    }
    return { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: directiveMsg } };
  }

  if (effectiveLevel === "off") {
    return hookHost === "cursor" ? { continue: true } : {};
  }

  const openChallenges = (doc.inbox || []).filter((i) => i.status === "open");
  const failedChecks = (doc.checks || []).filter((c) => c.status === "failed");
  const reconsiderDecs = (doc.ontology?.decisions || []).filter((d) => d.status === "reconsider");
  const openHypotheses = (doc.ontology?.hypotheses || []).filter((h) => h.status === "open" || h.status === "testing");
  const activePurposes = doc.intent?.active_purposes || [];
  const lastErr = sessMeta.last_error || null;

  if (
    openChallenges.length === 0 &&
    failedChecks.length === 0 &&
    reconsiderDecs.length === 0 &&
    openHypotheses.length === 0 &&
    activePurposes.length === 0 &&
    !lastErr &&
    !pendingOpp &&
    !pendingPartial
  ) {
    return hookHost === "cursor" ? { continue: true } : {};
  }

  const notes = [];
  if (lastErr) {
    notes.push(`Notice: previous Trueground review did not complete (${lastErr.code}: ${String(lastErr.message || "").slice(0, 120)}).`);
  }
  if (pendingPartial && pendingPartial.text) {
    const evNote = Array.isArray(pendingPartial.evidence) && pendingPartial.evidence.length > 0
      ? ` Evidence: ${pendingPartial.evidence.slice(0, 2).join("; ")}`
      : "";
    notes.push(`Trueground verified partial correction (rev ${pendingPartial.rev}, non-blocking): ${pendingPartial.text}${evNote} (Correct only these verified points openly with the user; do not overturn parts the verifier left intact.)`);
  }
  if (pendingOpp && pendingOpp.text) {
    notes.push(`Trueground strategic push (rev ${pendingOpp.rev}, non-blocking): ${pendingOpp.text} (Raise this openly with the user if relevant and challenge unexamined assumptions.)`);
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
  if (openHypotheses.length > 0) {
    const hypSummary = openHypotheses
      .slice(-2)
      .map((h) => {
        const criterion = h.falsify_if ? `falsify_if: ${h.falsify_if}` : (h.confirm_if ? `confirm_if: ${h.confirm_if}` : "");
        return criterion ? `[${h.id}] ${h.statement} (${criterion})` : `[${h.id}] ${h.statement}`;
      })
      .join(" | ")
      .slice(0, 380);
    notes.push(`Unverified hypotheses (${openHypotheses.length}): ${hypSummary}`);
  }
  if (reconsiderDecs.length > 0) {
    notes.push(`Living decisions to reconsider: ${reconsiderDecs.map((d) => `${d.title} (${d.id})`).join(", ")}`);
  }

  const additionalContext = `[Trueground active memory for ${doc.project_id}]\n${notes.join("\n")}`;
  const errNotice = lastErr
    ? `Trueground notice: previous review did not complete (${lastErr.code}: ${String(lastErr.message || "").slice(0, 120)}).`
    : null;

  if (hookHost === "antigravity") {
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: additionalContext
          }
        }
      ]
    };
  }
  if (hookHost === "cursor") {
    return {
      continue: true,
      agent_message: additionalContext,
      ...(errNotice ? { user_message: errNotice } : {})
    };
  }
  if (hookHost === "gemini") {
    return {
      ...(errNotice ? { systemMessage: errNotice } : {}),
      hookSpecificOutput: {
        hookEventName: "BeforeAgent",
        additionalContext
      }
    };
  }
  return {
    ...(errNotice ? { systemMessage: errNotice } : {}),
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      additionalContext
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
  lines.push("Action: Address the REQUIRED items above (or cite direct counter-evidence) before concluding. Be open with the user: briefly mention what Trueground caught (and any key strategic challenge or question worth raising with them) instead of silently hiding the intervention.");
  return lines.join("\n");
}

function formatTurnToolTrace(tools = []) {
  if (!Array.isArray(tools) || tools.length === 0) return "";
  const prioritized = [
    ...tools.filter((t) => (t.secretFindings && t.secretFindings.length > 0) || t.errored || MUTATING_TOOLS.has(t.name) || EXEC_TOOLS.has(t.name)),
    ...tools.filter((t) => !(t.secretFindings && t.secretFindings.length > 0) && !t.errored && !MUTATING_TOOLS.has(t.name) && !EXEC_TOOLS.has(t.name))
  ].slice(0, 16);
  const lines = [];
  for (const t of prioritized) {
    const status = t.errored ? "ERROR" : (t.completed === false ? "pending" : "ok");
    const cmdOrTarget = t.commandRedacted ? t.commandRedacted.slice(0, 260) : String(t.target || "").slice(0, 220);
    const credTag =
      Array.isArray(t.secretFindings) && t.secretFindings.length > 0
        ? ` [LITERAL_CREDENTIAL_IN_COMMAND: ${t.secretFindings.join(", ")} (raw value redacted)]`
        : "";
    let line = `- ${t.name} [${status}]: ${cmdOrTarget}${credTag}`;
    const showOut = t.outputPreview && (t.errored || EXEC_TOOLS.has(t.name) || (t.secretFindings && t.secretFindings.length > 0));
    if (showOut) {
      line += `\n  output: "${String(t.outputPreview).slice(0, 260)}"`;
    }
    lines.push(line);
  }
  return `\n\nTools executed this turn (redacted trace):\n${lines.join("\n")}`;
}

export function handleStopHook(payload = {}, { stateDir = null, host = null, fakeHandler = null, now = nowIso } = {}) {
  const hookHost = resolveHookHost(payload, host);
  if (hookHost === "antigravity") {
    if (payload?.terminationReason && payload.terminationReason !== "NO_TOOL_CALL") return {};
    if (payload?.fullyIdle === false) return {};
  }
  const cwd = resolvePayloadCwd(payload);
  if (shouldBypassHooks(cwd)) return {};

  const sid = resolvePayloadSessionId(payload);
  const preCfg = loadConfig(stateDir || null, { cwd: stateDir ? null : cwd });
  if (preCfg.hooks?.enabled === false) return {};

  const transcriptPath = payload.transcript_path || payload.transcriptPath || null;
  const parsed = parseClaudeTranscript(transcriptPath);
  const rawInlinePrompt = hookHost === "antigravity"
    ? extractAntigravityUserText(payload.prompt || payload.lastUserInput || "")
    : (typeof payload.prompt === "string" ? payload.prompt.trim() : "");
  const inlinePrompt = rawInlinePrompt && !isSystemWrapperPrompt(rawInlinePrompt) ? rawInlinePrompt : "";

  // Check subagent and automated cron skips BEFORE pinning/creating a session project file so they leave zero state clutter.
  if (preCfg.hooks?.skip_subagents !== false) {
    const subCheck = detectSubagentSession({
      payload,
      hookHost,
      transcriptPath,
      parsed,
      authenticatedOwnerPrompts: [],
      inlinePrompt
    });
    if (subCheck.isSubagent) return {};
  }
  if (preCfg.hooks?.skip_automated !== false) {
    const autoCheck = detectAutomatedSession({ payload, parsed, inlinePrompt });
    if (autoCheck.isAutomated) return {};
  }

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

  const loopActive =
    Boolean(payload.stop_hook_active === true) ||
    Number(payload.loop_count || 0) > 0 ||
    Boolean(payload.continuationActive === true) ||
    (hookHost === "antigravity" && Number(payload.executionNum || 0) > 1);
  if (loopActive) {
    mutateProject(
      resolved.stateDir,
      resolved.projectId,
      (d) => setSessionMeta(d, { awaiting_recheck: true, consecutive_blocks: 0 }),
      { workspace: resolved.workspace, now }
    );
    return {};
  }

  const authenticatedOwnerPrompts = (existingDoc.conversation_log || [])
    .filter((e) => e.role === "owner" && e.source === "user_prompt_hook" && String(e.session_id || "default") === sid && e.text)
    .map((e) => e.text)
    .slice(-15);
  const rawLatestOwner = inlinePrompt || parsed.latestUser || authenticatedOwnerPrompts[authenticatedOwnerPrompts.length - 1] || "";
  const latestUser = authenticatedOwnerPrompts[authenticatedOwnerPrompts.length - 1] || parsed.latestUser || inlinePrompt || "";

  // Handle inline mode directives cleanly even on Stop-only hosts (e.g. Codex CLI) and never review mode-switch acks.
  const prevMeta = getSessionMeta(existingDoc, sid);
  const stopDirective = parseSessionLevelDirective(rawLatestOwner);
  if (stopDirective) {
    const dirHash = shortHash(rawLatestOwner.slice(-500));
    if (prevMeta.last_directive_prompt_hash !== dirHash || prevMeta.level !== stopDirective) {
      mutateProject(
        resolved.stateDir,
        resolved.projectId,
        (d) =>
          setSessionMeta(d, {
            level: stopDirective,
            low_skipped_turns: 0,
            low_window_started_at: now(),
            last_directive_prompt_hash: dirHash,
            consecutive_blocks: 0
          }),
        { workspace: resolved.workspace, now }
      );
    }
    return {};
  }

  // Cross-host repeat-block loop guard (protects Gemini AfterAgent and other hosts that omit stop_hook_active).
  const promptHash = shortHash(latestUser.slice(-500));
  const lastBlockMs = prevMeta.last_block_at ? Date.parse(prevMeta.last_block_at) : 0;
  const nowMs = Date.parse(now()) || Date.now();
  if (
    Number(prevMeta.consecutive_blocks || 0) >= 1 &&
    prevMeta.last_blocked_prompt_hash === promptHash &&
    lastBlockMs > 0 &&
    Math.abs(nowMs - lastBlockMs) < 180_000
  ) {
    mutateProject(
      resolved.stateDir,
      resolved.projectId,
      (d) => setSessionMeta(d, { awaiting_recheck: true, consecutive_blocks: 0 }),
      { workspace: resolved.workspace, now }
    );
    return {};
  }

  const fallbackAssistant = String(payload.last_assistant_message || payload.prompt_response || payload.assistant_message || "").trim();
  const fullAssistant = parsed.latestAssistant || fallbackAssistant;
  const finalAssistant = parsed.finalAssistantText || fallbackAssistant;

  const rawLevel = String(prevMeta.level || cfg.hooks?.default_level || "normal").trim().toLowerCase();
  const effectiveLevel = VALID_HOOK_LEVELS.has(rawLevel) ? rawLevel : "normal";

  const sig = evaluateStopSignificance({
    latestUser,
    latestAssistant: finalAssistant || fullAssistant,
    latestTurnTools: parsed.latestTurnTools,
    projectDoc: existingDoc,
    sessionId: sid,
    stopHookActive: loopActive,
    skipBlindDefault: cfg.hooks?.skip_blind_on_stop !== false,
    level: effectiveLevel,
    lowEveryNTurns: cfg.hooks?.low_every_n_turns ?? 5,
    lowIntervalMinutes: cfg.hooks?.low_interval_minutes ?? 15,
    nowMs
  });

  if (!sig.run) {
    if (sig.countForCadence && prevMeta.last_cadence_hash !== sig.turnHash) {
      mutateProject(
        resolved.stateDir,
        resolved.projectId,
        (d) =>
          setSessionMeta(d, {
            low_skipped_turns: Number(prevMeta.low_skipped_turns || 0) + 1,
            last_cadence_hash: sig.turnHash,
            ...(!prevMeta.last_review_at && !prevMeta.low_window_started_at ? { low_window_started_at: now() } : {})
          }),
        { workspace: resolved.workspace, now }
      );
    }
    return {};
  }

  const effectiveOwnerPrompts = authenticatedOwnerPrompts.length > 0
    ? authenticatedOwnerPrompts
    : (inlinePrompt ? [inlinePrompt] : []);
  const goalText =
    effectiveOwnerPrompts.length > 0
      ? `Owner messages in this session:\n${effectiveOwnerPrompts.slice(-5).map((m, i) => `${i + 1}. ${m.slice(0, 600)}`).join("\n")}`
      : `Help the owner accomplish their goal cleanly in workspace ${resolved.workspace}.`;

  const toolSummary = formatTurnToolTrace(parsed.latestTurnTools);
  const redactedFull = redactSensitiveText(fullAssistant).text;
  const redactedFinal = redactSensitiveText(finalAssistant).text;
  const tailBody = redactedFull.length > 8000 ? `[...earlier turn text truncated...]\n${redactedFull.slice(-8000)}` : redactedFull;
  const conclusionSection =
    redactedFinal && redactedFinal !== redactedFull
      ? `Final assistant conclusion:\n${redactedFinal.slice(-4000)}\n\nRecent turn context:\n${tailBody.slice(-4000)}`
      : `Latest assistant response:\n${tailBody}`;
  const proposalText = `${conclusionSection}${toolSummary}`;

  // Pass 0 stateless risk triage (generalized across providers/small models; strictly fail-open and never skips explicit asks, post-block rechecks, low-mode checkpoints, shipping commits, or web-check-flagged turns).
  let triageResult = null;
  const bypassTriage =
    cfg.triage?.enabled === false ||
    String(cfg.triage?.provider || "auto").trim().toLowerCase() === "none" ||
    sig.reason === "explicit_owner_ask" ||
    Boolean(prevMeta.awaiting_recheck) ||
    String(sig.reason || "").startsWith("low_cadence_") ||
    (cfg.triage?.always_review_commit !== false &&
      (sig.reason === "explicit_completion_claim" || sig.reason === "unresolved_failed_checks"));

  if (!bypassTriage) {
    triageResult = runPass0Triage({
      stateDir: resolved.stateDir,
      config: cfg,
      goal: goalText,
      proposal: proposalText,
      phase: sig.phase,
      workItem: sig.reason,
      fakeHandler
    });
    appendEventLog(resolved.stateDir, resolved.projectId, {
      type: "hook_stop_triage",
      session_id: sid,
      action: triageResult.action,
      reason_code: triageResult.reason_code,
      provider: triageResult.provider,
      model: triageResult.model,
      risk_score: triageResult.risk_score,
      tier: triageResult.tier,
      needs_web_check: triageResult.needs_web_check,
      needs_workspace_check: triageResult.needs_workspace_check,
      elapsed_ms: triageResult.elapsed_ms
    });
    mutateProject(
      resolved.stateDir,
      resolved.projectId,
      (d) => {
        if (!d.triage_totals || typeof d.triage_totals !== "object") {
          d.triage_totals = { turns_triaged: 0, skipped: 0, forwarded: 0, web_overrides: 0, errors: 0 };
        }
        d.triage_totals.turns_triaged += 1;
        if (triageResult.action === "skip") d.triage_totals.skipped += 1;
        else d.triage_totals.forwarded += 1;
        if (triageResult.reason_code === "web_check_override") d.triage_totals.web_overrides += 1;
        if (triageResult.error) d.triage_totals.errors += 1;
        setSessionMeta(d, {
          last_triage: {
            at: now(),
            action: triageResult.action,
            reason_code: triageResult.reason_code,
            provider: triageResult.provider,
            model: triageResult.model,
            risk_score: triageResult.risk_score,
            needs_web_check: triageResult.needs_web_check
          },
          ...(triageResult.action === "skip" ? { last_reviewed_hash: sig.turnHash } : {})
        });
      },
      { workspace: resolved.workspace, now }
    );
    if (triageResult.action === "skip") {
      return {};
    }
  }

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
      ownerPrompts: effectiveOwnerPrompts,
      authenticatedOwnerPrompts,
      skipBlind: sig.skipBlind,
      evidenceDir: cfg.evidence_dir || null,
      notify: false,
      triageResult,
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

  const oppText = !shouldBlock && effectiveLevel !== "low" && typeof receipt.opportunity === "string" ? receipt.opportunity.trim() : "";
  const nextPendingOpp = oppText.length >= 12 ? { rev: receipt.revision, text: oppText.slice(0, 420), at: now() } : null;
  const partialCorr = !shouldBlock && receipt.route === "open_question" && receipt.partial_correction?.text
    ? {
        rev: receipt.revision,
        text: String(receipt.partial_correction.text).slice(0, 560),
        evidence: Array.isArray(receipt.partial_correction.evidence)
          ? receipt.partial_correction.evidence.slice(0, 2).map((e) => `[${e.locator}] "${String(e.quote || "").slice(0, 140)}"`)
          : [],
        at: now()
      }
    : null;

  const reviewDoneAt = now();
  mutateProject(
    resolved.stateDir,
    resolved.projectId,
    (d) =>
      setSessionMeta(d, {
        last_reviewed_hash: sig.turnHash,
        last_cadence_hash: sig.turnHash,
        last_review_at: reviewDoneAt,
        low_window_started_at: reviewDoneAt,
        low_skipped_turns: 0,
        awaiting_recheck: false,
        last_error: receipt.verifier_error || null,
        pending_opportunity: nextPendingOpp,
        pending_partial: partialCorr,
        consecutive_blocks: shouldBlock ? Number(prevMeta.consecutive_blocks || 0) + 1 : 0,
        ...(shouldBlock ? { last_block_at: reviewDoneAt, last_blocked_prompt_hash: promptHash } : {})
      }),
    { workspace: resolved.workspace, now }
  );

  if (shouldBlock) {
    const reason = formatBlockReason(receipt);
    if (hookHost === "antigravity") {
      return { decision: "continue", reason };
    }
    if (hookHost === "gemini") {
      return { decision: "deny", reason };
    }
    if (hookHost === "cursor") {
      return { followup_message: reason };
    }
    return {
      decision: "block",
      reason
    };
  }
  return {};
}
