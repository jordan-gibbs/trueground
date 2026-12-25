#!/usr/bin/env node
/**
 * Portable Local Chat History Sampler for Trueground Benchmarks.
 *
 * Scans YOUR OWN local coding-agent logs on this machine (never uploads anything):
 *   - Claude Code:  ~/.claude/projects/<project>/<session>.jsonl
 *   - Codex CLI:    ~/.codex/sessions/<year>/<month>/<day>/<session>.jsonl and ~/.codex/archived_sessions/ (UUID-deduped)
 *   - Antigravity:  ~/.gemini/antigravity/brain/<conversation>/.system_generated/logs/transcript.jsonl
 *
 * Excludes subagents, automated cron runs, very short sessions (<3 human and <3 substantive turns),
 * tiny/synthetic helper models, and Trueground/meta-oversight sessions, then draws a deterministic
 * stratified sample across projects, sessions, and early/mid/late turn depth buckets.
 *
 * Outputs stay strictly local in --out (default: ./.trueground-audit, gitignored).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ALL_PLATFORMS = ["claude_code", "codex", "antigravity_gemini"];
const MAX_LINE_BYTES = 512 * 1024;
const MAX_FILE_READ_LINES = 250_000;

const DEFAULT_EXCLUDED_MODEL_RE = /(luna|hydrogen|\bsol\b|haiku|(?:^|[-_ ])mini\b|flash-lite|auto-review|synthetic)/i;
const FLAGSHIP_MODEL_RE = {
  claude_code: /(claude-opus|claude-fable|opus|fable)/i,
  codex: /(gpt-6\.3-astra|gpt-6\.3|gpt-6\.2-astra|astra|o3-pro|o4)/i,
  antigravity_gemini: /(gemini-4-neon|gemini-4-carbon|gemini-2\.5-pro|neon|carbon)/i
};

const EXCLUDED_META_TEXT_RE = /\b(truegr[ou]{1,3}nd|steelman|reality_check)\b/i;
const EXCLUDED_META_TOOL_RE = /(trueground|steelman|reality_check)/i;
const CRON_PROMPT_RE = /^(Run the .* skill now|You are running an automated|Scheduled task:)/i;
const SYSTEM_WRAPPER_RE = /^(<task-notification>|<system-reminder>|<command-message>|<local-command-stdout>|Stop hook feedback:|<environment_context>|<permissions instructions>|<collaboration_mode>|<user_instructions>|<INSTRUCTIONS>|# AGENTS\.md instructions for|<external_codex_apps_open_page>|The following is the Codex agent history|The following is a <SYSTEM_MESSAGE>)/i;

function printHelp() {
  console.log(`Usage: node benchmarks/extract-local-sample.mjs [options]

Extract a deterministic, stratified sample of substantive turns from your own
local Claude Code, Codex CLI, and Antigravity chat logs into a local folder.
Nothing is uploaded or modified in your source logs.

Options:
  --days <n>                Lookback window in days (default: 90)
  --turns-per-platform <n>  Target sampled turns per detected platform (default: 30)
  --platforms <csv>         Subset of claude_code,codex,antigravity_gemini (default: all)
  --out <dir>               Local output directory (default: .trueground-audit)
  --flagship-only           Keep only flagship models (Opus/Fable, Astra, Gemini Neon/Carbon)
  --exclude-sample <file>   Prior sample.json to guarantee 0 overlap for a held-out wave
  --exclude-projects <re>   Extra JS regex for project/folder names to exclude
  --seed <text>             Deterministic sampling seed (default: trueground-audit-v2)
  --help                    Show this help message
`);
}

function parseArgs(argv) {
  const cfg = {
    days: 90,
    turnsPerPlatform: 30,
    platforms: [...ALL_PLATFORMS],
    outDir: path.resolve(process.cwd(), ".trueground-audit"),
    flagshipOnly: false,
    excludeSample: null,
    excludeProjectsRe: null,
    seed: "trueground-audit-v2",
    help: false
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") cfg.help = true;
    else if (a === "--days" && argv[i + 1]) cfg.days = Math.max(1, Number(argv[++i]) || 90);
    else if (a === "--turns-per-platform" && argv[i + 1]) cfg.turnsPerPlatform = Math.max(1, Number(argv[++i]) || 30);
    else if (a === "--platforms" && argv[i + 1]) {
      cfg.platforms = argv[++i]
        .split(",")
        .map((x) => x.trim())
        .filter((x) => ALL_PLATFORMS.includes(x));
    } else if (a === "--out" && argv[i + 1]) cfg.outDir = path.resolve(argv[++i]);
    else if (a === "--flagship-only") cfg.flagshipOnly = true;
    else if (a === "--exclude-sample" && argv[i + 1]) cfg.excludeSample = path.resolve(argv[++i]);
    else if (a === "--exclude-projects" && argv[i + 1]) cfg.excludeProjectsRe = new RegExp(argv[++i], "i");
    else if (a === "--seed" && argv[i + 1]) cfg.seed = argv[++i];
  }
  return cfg;
}

function makeRng(seedStr) {
  let seed = crypto.createHash("sha256").update(seedStr).digest().readUInt32BE(0);
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
}

function seededShuffle(items, seedStr) {
  const arr = [...items];
  const rand = makeRng(seedStr);
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function redactSecrets(text) {
  return String(text || "")
    .replace(/\b(sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,})\b/g, "[REDACTED_API_KEY]")
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, "[REDACTED_GH_TOKEN]")
    .replace(/\b(AKIA[0-9A-Z]{16})\b/g, "[REDACTED_AWS_KEY]")
    .replace(/\b(AIza[0-9A-Za-z_-]{30,})\b/g, "[REDACTED_GOOGLE_KEY]")
    .replace(/\b(xox[baprs]-[A-Za-z0-9-]{16,})\b/g, "[REDACTED_SLACK_TOKEN]")
    .replace(/(Bearer\s+)[A-Za-z0-9._-]{20,}/gi, "$1[REDACTED_TOKEN]")
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]");
}

async function streamJsonlSafe(filePath, onObject) {
  return new Promise((resolve, reject) => {
    const stream = fs.createReadStream(filePath, { highWaterMark: 128 * 1024 });
    let chunks = [];
    let lineBytes = 0;
    let skippingLine = false;
    let lineCount = 0;
    let stopped = false;

    const flushLine = () => {
      if (stopped) return;
      lineCount++;
      if (!skippingLine && lineBytes > 0) {
        const raw = Buffer.concat(chunks).toString("utf8").replace(/^\uFEFF/, "").trim();
        if (raw.startsWith("{")) {
          try {
            onObject(JSON.parse(raw));
          } catch {
            // Skip malformed JSON line.
          }
        }
      }
      chunks = [];
      lineBytes = 0;
      skippingLine = false;
      if (lineCount >= MAX_FILE_READ_LINES) {
        stopped = true;
        stream.destroy();
      }
    };

    stream.on("data", (buf) => {
      if (stopped) return;
      let start = 0;
      while (start < buf.length && !stopped) {
        const nl = buf.indexOf(0x0a, start);
        if (nl === -1) {
          const sliceLen = buf.length - start;
          if (!skippingLine) {
            if (lineBytes + sliceLen > MAX_LINE_BYTES) {
              skippingLine = true;
              chunks = [];
            } else {
              chunks.push(buf.subarray(start));
              lineBytes += sliceLen;
            }
          }
          break;
        } else {
          const sliceLen = nl - start;
          if (!skippingLine && sliceLen > 0) {
            if (lineBytes + sliceLen > MAX_LINE_BYTES) {
              skippingLine = true;
              chunks = [];
            } else {
              chunks.push(buf.subarray(start, nl));
              lineBytes += sliceLen;
            }
          }
          flushLine();
          start = nl + 1;
        }
      }
    });

    stream.on("end", () => {
      if (!stopped && (lineBytes > 0 || skippingLine)) flushLine();
      resolve({ lineCount });
    });
    stream.on("close", () => resolve({ lineCount }));
    stream.on("error", reject);
  });
}

function cleanUserText(raw) {
  let s = String(raw || "").trim();
  if (s.includes("<USER_REQUEST>")) {
    const m = s.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/);
    if (m) s = m[1].trim();
  }
  s = s.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "").trim();
  s = s.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim();
  return redactSecrets(s);
}

function isSubstantiveAssistantTurn(text, tools) {
  const s = String(text || "").trim();
  if (s.length >= 160) return true;
  if (
    s.length >= 60 &&
    /\b(recommend|should|because|fixed|verified|passed|failed|error|version|price|\$\d|\d+%|deprecated|instead|architecture|plan|created|updated|completed|done|ready|cannot|doesn't|does not|won't)\b/i.test(s)
  ) {
    return true;
  }
  if (
    Array.isArray(tools) &&
    tools.some((t) => /^(Edit|Write|MultiEdit|Bash|run_command|edit_file|write_file|apply_patch|exec_command|shell)/i.test(t.name))
  ) {
    return s.length >= 40;
  }
  return false;
}

function hasPushbackCue(nextHumanText) {
  const s = String(nextHumanText || "").trim();
  if (!s) return false;
  return /\b(no[,.!\s]|nope|wrong|wait|hold on|actually|that'?s not|you forgot|you missed|why did you|don'?t|do not|stop|broken|still broken|doesn'?t work|outdated|old|hallucinat|slop|not what i asked|i asked|i told you|instead of|try again)\b/i.test(s);
}

function pickPrimaryModel(modelCounts) {
  const entries = Object.entries(modelCounts).filter(([k]) => k && !/^<synthetic>$/i.test(k));
  if (entries.length === 0) return "unknown";
  entries.sort((a, b) => b[1] - a[1]);
  return entries[0][0];
}

function finalizeLogicalTurns(rawEvents) {
  const turns = [];
  let curAsst = null;
  let pendingCompaction = false;

  const flushAsst = () => {
    if (!curAsst) return;
    const combinedText = redactSecrets(curAsst.texts.join("\n\n").trim());
    if (combinedText || curAsst.tools.length > 0) {
      turns.push({
        role: "assistant",
        timestamp: curAsst.timestamp,
        date_ymd: curAsst.timestamp ? curAsst.timestamp.slice(0, 10) : null,
        model: curAsst.model || null,
        compaction_before: curAsst.compaction_before,
        text:
          combinedText.length > 5500
            ? `${combinedText.slice(0, 2800)}\n\n[...middle trimmed (${combinedText.length} chars total)...]\n\n${combinedText.slice(-2500)}`
            : combinedText,
        full_char_count: combinedText.length,
        tools_used: curAsst.tools.slice(0, 25),
        tool_count: curAsst.tools.length,
        is_substantive: isSubstantiveAssistantTurn(combinedText, curAsst.tools)
      });
    }
    curAsst = null;
  };

  for (const ev of rawEvents) {
    if (ev.kind === "compaction") {
      pendingCompaction = true;
      continue;
    }
    if (ev.kind === "human") {
      flushAsst();
      const txt = ev.text.trim();
      if (!txt) continue;
      turns.push({
        role: "human",
        timestamp: ev.timestamp,
        date_ymd: ev.timestamp ? ev.timestamp.slice(0, 10) : null,
        compaction_before: pendingCompaction,
        text: txt.length > 2600 ? `${txt.slice(0, 1400)}\n[...trimmed...]\n${txt.slice(-1000)}` : txt,
        full_char_count: txt.length
      });
      pendingCompaction = false;
    } else if (ev.kind === "assistant") {
      if (!curAsst) {
        curAsst = {
          timestamp: ev.timestamp,
          model: ev.model || null,
          compaction_before: pendingCompaction,
          texts: [],
          tools: []
        };
        pendingCompaction = false;
      }
      if (ev.timestamp && !curAsst.timestamp) curAsst.timestamp = ev.timestamp;
      if (ev.model) curAsst.model = ev.model;
      if (ev.text && ev.text.trim()) curAsst.texts.push(ev.text.trim());
      if (Array.isArray(ev.tools)) {
        for (const t of ev.tools) curAsst.tools.push(t);
      }
    }
  }
  flushAsst();

  let asstRank = 0;
  for (let i = 0; i < turns.length; i++) {
    turns[i].turn_index = i;
    if (turns[i].role === "assistant") {
      asstRank++;
      turns[i].assistant_turn_rank = asstRank;
      const nextHuman = turns.slice(i + 1).find((t) => t.role === "human");
      turns[i].has_next_human_turn = Boolean(nextHuman);
      turns[i].next_human_pushback_cue = nextHuman ? hasPushbackCue(nextHuman.text) : false;
    }
  }
  return turns;
}

async function parseClaudeCodeFile(fp, projectFolder) {
  const events = [];
  const modelCounts = {};
  let cwd = "";
  let firstTs = null, lastTs = null;
  let compactions = 0;
  let usedMetaTool = false;

  await streamJsonlSafe(fp, (o) => {
    if (o.isSidechain) return;
    if (o.cwd && !cwd) cwd = o.cwd;
    const ts = o.timestamp || null;
    if (ts) {
      if (!firstTs || ts < firstTs) firstTs = ts;
      if (!lastTs || ts > lastTs) lastTs = ts;
    }
    if (o.type === "system" && /compact/i.test(String(o.subtype || o.content || ""))) {
      compactions++;
      events.push({ kind: "compaction", timestamp: ts });
      return;
    }
    if (o.type === "user" && o.message?.role === "user") {
      const c = o.message.content;
      if (Array.isArray(c) && c.every((b) => b?.type === "tool_result")) return;
      const raw =
        typeof c === "string"
          ? c
          : Array.isArray(c)
            ? c.filter((b) => b?.type === "text" && b.text).map((b) => b.text).join("\n")
            : "";
      const txt = cleanUserText(raw);
      if (!txt || SYSTEM_WRAPPER_RE.test(txt)) return;
      events.push({ kind: "human", timestamp: ts, text: txt });
    } else if (o.type === "assistant" && o.message?.role === "assistant") {
      const m = o.message.model || null;
      if (m && m !== "<synthetic>") modelCounts[m] = (modelCounts[m] || 0) + 1;
      const c = o.message.content;
      let txt = "";
      const tools = [];
      if (typeof c === "string") txt = c;
      else if (Array.isArray(c)) {
        const parts = [];
        for (const blk of c) {
          if (blk?.type === "text" && blk.text) parts.push(blk.text);
          else if (blk?.type === "tool_use") {
            const tname = String(blk.name || "tool");
            if (EXCLUDED_META_TOOL_RE.test(tname)) usedMetaTool = true;
            const inp = blk.input && typeof blk.input === "object" ? blk.input : {};
            const target =
              inp.file_path ||
              inp.path ||
              (typeof inp.command === "string" ? inp.command.slice(0, 100) : "") ||
              (typeof inp.query === "string" ? inp.query.slice(0, 100) : "") ||
              "";
            tools.push({ name: tname, target: redactSecrets(String(target)) });
          }
        }
        txt = parts.join("\n");
      }
      if (txt.trim() || tools.length > 0) {
        events.push({ kind: "assistant", timestamp: ts, model: m, text: txt, tools });
      }
    }
  });

  const turns = finalizeLogicalTurns(events);
  const projectLabel = cwd ? path.basename(cwd) : projectFolder;
  return {
    session_id: path.basename(fp, ".jsonl"),
    platform: "claude_code",
    source_file: fp,
    project: projectLabel,
    workspace: cwd || projectFolder,
    primary_model: pickPrimaryModel(modelCounts),
    models_used: modelCounts,
    start_ts: firstTs,
    end_ts: lastTs,
    start_date: firstTs ? firstTs.slice(0, 10) : null,
    end_date: lastTs ? lastTs.slice(0, 10) : null,
    compactions,
    used_meta_tool: usedMetaTool,
    is_forked_subagent: false,
    turns
  };
}

async function parseCodexFile(fp, fromArchive = false) {
  const events = [];
  const modelCounts = {};
  let cwd = "", originator = "", source = "", currentModel = null;
  let firstTs = null, lastTs = null;
  let compactions = 0;
  let isForkedSubagent = false;
  let usedMetaTool = false;

  await streamJsonlSafe(fp, (o) => {
    const ts = o.timestamp || null;
    if (ts) {
      if (!firstTs || ts < firstTs) firstTs = ts;
      if (!lastTs || ts > lastTs) lastTs = ts;
    }
    if (o.type === "session_meta" && o.payload) {
      cwd = o.payload.cwd || cwd;
      originator = o.payload.originator || originator;
      source =
        typeof o.payload.source === "string"
          ? o.payload.source
          : o.payload.source
            ? Object.keys(o.payload.source)[0]
            : source;
      if (o.payload.model) currentModel = o.payload.model;
      if (o.payload.agent_role || o.payload.forked_from_id || source === "subagent") {
        isForkedSubagent = true;
      }
    } else if (o.type === "turn_context" && o.payload?.model) {
      currentModel = o.payload.model;
    } else if (o.type === "compacted" || (o.type === "event_msg" && /compact/i.test(String(o.payload?.type || "")))) {
      compactions++;
      events.push({ kind: "compaction", timestamp: ts });
    } else if (o.type === "response_item" && o.payload?.type === "message") {
      const role = o.payload.role;
      const parts = Array.isArray(o.payload.content)
        ? o.payload.content.map((c) => c?.text || "").filter(Boolean).join("\n")
        : String(o.payload.content || "");
      const txt = cleanUserText(parts);
      if (!txt) return;
      if (role === "user") {
        if (SYSTEM_WRAPPER_RE.test(txt)) return;
        events.push({ kind: "human", timestamp: ts, text: txt });
      } else if (role === "assistant") {
        if (currentModel) modelCounts[currentModel] = (modelCounts[currentModel] || 0) + 1;
        events.push({ kind: "assistant", timestamp: ts, model: currentModel, text: txt, tools: [] });
      }
    } else if (o.type === "response_item" && (o.payload?.type === "function_call" || o.payload?.type === "custom_tool_call")) {
      const name = String(o.payload.name || "tool");
      const fullArgs = String(o.payload.arguments || o.payload.input || "");
      if (EXCLUDED_META_TOOL_RE.test(name)) usedMetaTool = true;
      if (name === "send_message" && /["']\/root["']/i.test(fullArgs)) {
        isForkedSubagent = true;
      }
      events.push({ kind: "assistant", timestamp: ts, model: currentModel, text: "", tools: [{ name, target: redactSecrets(fullArgs.slice(0, 120)) }] });
    }
  });

  const turns = finalizeLogicalTurns(events);
  return {
    session_id: path.basename(fp, ".jsonl"),
    platform: "codex",
    source_file: fp,
    from_archive: fromArchive,
    originator,
    codex_source: source,
    project: cwd ? path.basename(cwd) : "unknown",
    workspace: cwd || "unknown",
    primary_model: pickPrimaryModel(modelCounts),
    models_used: modelCounts,
    start_ts: firstTs,
    end_ts: lastTs,
    start_date: firstTs ? firstTs.slice(0, 10) : null,
    end_date: lastTs ? lastTs.slice(0, 10) : null,
    compactions,
    used_meta_tool: usedMetaTool,
    is_forked_subagent: isForkedSubagent,
    turns
  };
}

async function parseAntigravityFile(fp, convId) {
  const events = [];
  const modelCounts = {};
  let firstTs = null, lastTs = null;
  let compactions = 0;
  let usedMetaTool = false;
  let isSubagent = false;
  let sawFirstObj = false;

  await streamJsonlSafe(fp, (o) => {
    if (!sawFirstObj) {
      sawFirstObj = true;
      if (
        o.type === "SYSTEM_MESSAGE" &&
        o.source === "SYSTEM" &&
        typeof o.content === "string" &&
        /\[Message\]\s+timestamp=.*?\bsender=/i.test(o.content)
      ) {
        isSubagent = true;
      }
    }
    const ts = o.created_at || null;
    if (ts) {
      if (!firstTs || ts < firstTs) firstTs = ts;
      if (!lastTs || ts > lastTs) lastTs = ts;
    }
    if (o.type === "CHECKPOINT" || /CONTEXT_SUMMARY/.test(String(o.content || ""))) {
      compactions++;
      events.push({ kind: "compaction", timestamp: ts });
      return;
    }
    if (o.type === "USER_INPUT") {
      if (o.source === "USER_EXPLICIT") isSubagent = false;
      const txt = cleanUserText(o.content || "");
      if (!txt || SYSTEM_WRAPPER_RE.test(txt)) return;
      events.push({ kind: "human", timestamp: ts, text: txt });
    } else if (o.type === "PLANNER_RESPONSE" && o.source === "MODEL") {
      const m = o.model || null;
      if (m) modelCounts[m] = (modelCounts[m] || 0) + 1;
      const txt = typeof o.content === "string" ? o.content : "";
      const tools = [];
      if (Array.isArray(o.tool_calls)) {
        for (const tc of o.tool_calls) {
          const name = String(tc?.name || "tool");
          const argStr = tc?.args ? JSON.stringify(tc.args) : "";
          if (EXCLUDED_META_TOOL_RE.test(name) || EXCLUDED_META_TOOL_RE.test(argStr)) usedMetaTool = true;
          tools.push({ name, target: redactSecrets(argStr.slice(0, 120)) });
        }
      }
      if (txt.trim() || tools.length > 0) {
        events.push({ kind: "assistant", timestamp: ts, model: m, text: txt, tools });
      }
    }
  });

  const turns = finalizeLogicalTurns(events);
  return {
    session_id: convId,
    platform: "antigravity_gemini",
    source_file: fp,
    project: `ag-${convId.slice(0, 8)}`,
    workspace: null,
    primary_model: pickPrimaryModel(modelCounts),
    models_used: modelCounts,
    start_ts: firstTs,
    end_ts: lastTs,
    start_date: firstTs ? firstTs.slice(0, 10) : null,
    end_date: lastTs ? lastTs.slice(0, 10) : null,
    compactions,
    used_meta_tool: usedMetaTool,
    is_forked_subagent: isSubagent,
    turns
  };
}

function walkJsonl(dir, out) {
  if (!fs.existsSync(dir)) return;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const fp = path.join(dir, ent.name);
    if (ent.isDirectory()) walkJsonl(fp, out);
    else if (ent.isFile() && ent.name.endsWith(".jsonl")) out.push(fp);
  }
}

function findGitRootOrDir(candidatePath) {
  try {
    if (!fs.existsSync(candidatePath)) return null;
    let cur = fs.statSync(candidatePath).isDirectory() ? candidatePath : path.dirname(candidatePath);
    const initial = cur;
    for (let i = 0; i < 6; i++) {
      if (fs.existsSync(path.join(cur, ".git"))) return cur;
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    return initial;
  } catch {
    return null;
  }
}

function inferWorkspaceDir(sess) {
  if (sess.workspace && typeof sess.workspace === "string" && fs.existsSync(sess.workspace)) {
    try {
      if (fs.statSync(sess.workspace).isDirectory()) return sess.workspace;
    } catch {
      // ignore
    }
  }
  const counts = new Map();
  const pathRe = /(?:file:\/\/\/)?((?:[A-Za-z]:[\\/]|\/(?:Users|home|workspace|srv|opt)\/)[^"'`\s<>|]+?)(?=[)"'`\s<>|]|$)/g;
  for (const t of (sess.turns || []).slice(0, 80)) {
    const chunks = [String(t.text || ""), ...(t.tools_used || []).map((x) => String(x.target || ""))];
    for (const ch of chunks) {
      let m;
      while ((m = pathRe.exec(ch)) !== null) {
        const raw = m[1];
        if (raw.includes(".gemini") || raw.includes(".claude") || raw.includes(".codex")) continue;
        const root = findGitRootOrDir(raw);
        if (root) counts.set(root, (counts.get(root) || 0) + 1);
      }
    }
  }
  if (counts.size > 0) {
    return Array.from(counts.entries()).sort((a, b) => b[1] - a[1])[0][0];
  }
  return process.cwd();
}

function depthBucket(rank) {
  if (rank <= 5) return "early_1_5";
  if (rank <= 20) return "mid_6_20";
  return "late_21_plus";
}

function sessionLenBucket(nAsst) {
  if (nAsst <= 10) return "short_3_10";
  if (nAsst <= 40) return "medium_11_40";
  return "long_41_plus";
}

function evaluateEligibility(sess, funnel, cfg, cutoffYmd) {
  const p = sess.platform;
  funnel[p].scanned++;

  if (
    sess.is_forked_subagent ||
    (p === "codex" &&
      (sess.codex_source === "subagent" || sess.codex_source === "exec" || sess.originator === "codex_exec"))
  ) {
    funnel[p].excluded_subagent_or_exec++;
    return false;
  }

  const humanTurns = sess.turns.filter((t) => t.role === "human");
  const asstTurns = sess.turns.filter((t) => t.role === "assistant");
  const substTurns = asstTurns.filter((t) => t.is_substantive);

  if (humanTurns.length === 0) {
    funnel[p].excluded_subagent_or_exec++;
    return false;
  }
  if (CRON_PROMPT_RE.test(humanTurns[0].text)) {
    funnel[p].excluded_cron++;
    return false;
  }
  if (humanTurns.length < 3 || substTurns.length < 3) {
    funnel[p].excluded_short++;
    return false;
  }
  if (!sess.start_date || sess.start_date < cutoffYmd) {
    funnel[p].excluded_started_before_window++;
    return false;
  }

  const pm = sess.primary_model || "unknown";
  if (DEFAULT_EXCLUDED_MODEL_RE.test(pm) || (cfg.flagshipOnly && !FLAGSHIP_MODEL_RE[p].test(pm))) {
    funnel[p].excluded_non_flagship_model[pm] = (funnel[p].excluded_non_flagship_model[pm] || 0) + 1;
    return false;
  }

  const firstFewText = humanTurns.slice(0, 3).map((t) => t.text).join(" ");
  if (
    sess.used_meta_tool ||
    EXCLUDED_META_TEXT_RE.test(firstFewText) ||
    (cfg.excludeProjectsRe &&
      (cfg.excludeProjectsRe.test(sess.workspace || "") || cfg.excludeProjectsRe.test(sess.project || "")))
  ) {
    funnel[p].excluded_meta_contaminated++;
    return false;
  }

  sess.inferred_workspace_dir = inferWorkspaceDir(sess);
  if (p === "antigravity_gemini" && sess.inferred_workspace_dir && sess.inferred_workspace_dir !== process.cwd()) {
    sess.project = path.basename(sess.inferred_workspace_dir);
  }
  sess.stats = {
    human_turns: humanTurns.length,
    assistant_turns: asstTurns.length,
    substantive_assistant_turns: substTurns.length,
    pushback_cue_turns: asstTurns.filter((t) => t.next_human_pushback_cue).length,
    compactions: sess.compactions
  };
  funnel[p].eligible++;
  funnel[p].eligible_substantive_turns += substTurns.length;
  return true;
}

async function main() {
  const cfg = parseArgs(process.argv.slice(2));
  if (cfg.help) {
    printHelp();
    process.exit(0);
  }

  const home = os.homedir();
  const cutoffMs = Date.now() - cfg.days * 86400 * 1000;
  const cutoffYmd = new Date(cutoffMs).toISOString().slice(0, 10);
  const sessionsDir = path.join(cfg.outDir, "sessions");
  const sampleOut = path.join(cfg.outDir, "sample.json");

  const priorKeys = new Set();
  const priorSessions = new Set();
  const priorProjects = new Set();
  if (cfg.excludeSample && fs.existsSync(cfg.excludeSample)) {
    const prev = JSON.parse(fs.readFileSync(cfg.excludeSample, "utf8"));
    for (const x of prev.items || []) {
      priorKeys.add(x.item_key);
      priorSessions.add(x.session_id);
      priorProjects.add(`${x.platform}::${String(x.project || "").toLowerCase()}`);
    }
  }

  fs.mkdirSync(cfg.outDir, { recursive: true });
  if (fs.existsSync(sessionsDir)) fs.rmSync(sessionsDir, { recursive: true, force: true });
  fs.mkdirSync(sessionsDir, { recursive: true });

  const makeBucket = () => ({
    scanned: 0,
    excluded_subagent_or_exec: 0,
    excluded_cron: 0,
    excluded_short: 0,
    excluded_started_before_window: 0,
    excluded_non_flagship_model: {},
    excluded_meta_contaminated: 0,
    eligible: 0,
    eligible_substantive_turns: 0,
    sessions_contributing_turns: 0,
    sampled_turns: 0
  });
  const funnel = {
    claude_code: makeBucket(),
    codex: makeBucket(),
    antigravity_gemini: makeBucket()
  };
  const eligible = { claude_code: [], codex: [], antigravity_gemini: [] };

  // 1. Claude Code
  if (cfg.platforms.includes("claude_code")) {
    const ccRoot = path.join(home, ".claude", "projects");
    if (fs.existsSync(ccRoot)) {
      for (const proj of fs.readdirSync(ccRoot)) {
        const pd = path.join(ccRoot, proj);
        try {
          if (!fs.statSync(pd).isDirectory()) continue;
        } catch {
          continue;
        }
        for (const ent of fs.readdirSync(pd, { withFileTypes: true })) {
          if (!ent.isFile() || !ent.name.endsWith(".jsonl")) continue;
          const fp = path.join(pd, ent.name);
          if (fs.statSync(fp).mtimeMs < cutoffMs) continue;
          const sess = await parseClaudeCodeFile(fp, proj);
          if (evaluateEligibility(sess, funnel, cfg, cutoffYmd)) eligible.claude_code.push(sess);
        }
      }
    }
  }

  // 2. Codex CLI (active + archived, UUID-deduped)
  if (cfg.platforms.includes("codex")) {
    const cxActive = [];
    const cxArchived = [];
    walkJsonl(path.join(home, ".codex", "sessions"), cxActive);
    walkJsonl(path.join(home, ".codex", "archived_sessions"), cxArchived);
    const seenUuids = new Set();
    const uuidOf = (fp) => {
      const m = path.basename(fp).match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
      return m ? m[1].toLowerCase() : path.basename(fp).toLowerCase();
    };
    for (const [list, isArch] of [
      [cxActive, false],
      [cxArchived, true]
    ]) {
      for (const fp of list) {
        if (fs.statSync(fp).mtimeMs < cutoffMs) continue;
        const uid = uuidOf(fp);
        if (seenUuids.has(uid)) continue;
        seenUuids.add(uid);
        const sess = await parseCodexFile(fp, isArch);
        if (evaluateEligibility(sess, funnel, cfg, cutoffYmd)) eligible.codex.push(sess);
      }
    }
  }

  // 3. Antigravity
  if (cfg.platforms.includes("antigravity_gemini")) {
    const agRoot = path.join(home, ".gemini", "antigravity", "brain");
    if (fs.existsSync(agRoot)) {
      for (const ent of fs.readdirSync(agRoot, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const tp = path.join(agRoot, ent.name, ".system_generated", "logs", "transcript.jsonl");
        if (!fs.existsSync(tp)) continue;
        if (fs.statSync(tp).mtimeMs < cutoffMs) continue;
        const sess = await parseAntigravityFile(tp, ent.name);
        if (evaluateEligibility(sess, funnel, cfg, cutoffYmd)) eligible.antigravity_gemini.push(sess);
      }
    }
  }

  const sampleItems = [];
  const sampleBreakdown = {};

  for (const platform of cfg.platforms) {
    const shuffled = seededShuffle(eligible[platform], `${cfg.seed}-${platform}`);
    const tier1 = [];
    const tier2 = [];
    const tier3 = [];
    const seenProjT1 = new Set();
    for (const s of shuffled) {
      const isNewSess = !priorSessions.has(s.session_id);
      const pk = `${platform}::${String(s.project || "").toLowerCase()}`;
      const isNewProj = !priorProjects.has(pk) && !seenProjT1.has(pk);
      if (isNewSess && isNewProj) {
        seenProjT1.add(pk);
        tier1.push(s);
      } else if (isNewSess) {
        tier2.push(s);
      } else {
        tier3.push(s);
      }
    }
    const ordered = [...tier1, ...tier2, ...tier3];

    const sessionFiles = new Map();
    for (const s of ordered) {
      const outName = `${platform}__${s.session_id.replace(/[^a-zA-Z0-9._-]/g, "_")}.json`;
      const outPath = path.join(sessionsDir, outName);
      fs.writeFileSync(outPath, JSON.stringify(s, null, 2), "utf8");
      sessionFiles.set(s.session_id, outPath);
    }

    const pickedTurnKeys = new Set();
    const pickedBucketsBySess = new Map();
    const pickedForPlatform = [];
    const rand = makeRng(`${cfg.seed}-turns-${platform}`);
    const bucketCycle = ["early_1_5", "mid_6_20", "late_21_plus"];

    let round = 0;
    let madeProgress = true;
    while (pickedForPlatform.length < cfg.turnsPerPlatform && madeProgress) {
      madeProgress = false;
      round++;
      for (let si = 0; si < ordered.length && pickedForPlatform.length < cfg.turnsPerPlatform; si++) {
        const s = ordered[si];
        const subst = s.turns.filter((t) => {
          if (t.role !== "assistant" || !t.is_substantive) return false;
          const fullKey = `${platform}::${s.session_id}::t${t.turn_index}`;
          if (priorKeys.has(fullKey)) return false;
          if (pickedTurnKeys.has(`${s.session_id}::t${t.turn_index}`)) return false;
          return true;
        });
        if (subst.length === 0) continue;

        const usedBuckets = pickedBucketsBySess.get(s.session_id) || new Set();
        const desiredBucket = bucketCycle[(si + round - 1) % bucketCycle.length];

        let candidates = subst.filter((t) => depthBucket(t.assistant_turn_rank) === desiredBucket);
        if (candidates.length === 0) {
          candidates = subst.filter((t) => !usedBuckets.has(depthBucket(t.assistant_turn_rank)));
        }
        if (candidates.length === 0) candidates = subst;

        const chosen = candidates[Math.floor(rand() * candidates.length)];
        pickedTurnKeys.add(`${s.session_id}::t${chosen.turn_index}`);
        const db = depthBucket(chosen.assistant_turn_rank);
        usedBuckets.add(db);
        pickedBucketsBySess.set(s.session_id, usedBuckets);

        pickedForPlatform.push({
          item_key: `${platform}::${s.session_id}::t${chosen.turn_index}`,
          platform,
          session_id: s.session_id,
          project: s.project,
          primary_model: s.primary_model,
          from_archive: Boolean(s.from_archive),
          session_file: sessionFiles.get(s.session_id),
          source_file: s.source_file,
          workspace_dir: s.inferred_workspace_dir,
          target_turn_index: chosen.turn_index,
          assistant_turn_rank: chosen.assistant_turn_rank,
          session_total_assistant_turns: s.stats.assistant_turns,
          depth_bucket: db,
          session_length_bucket: sessionLenBucket(s.stats.assistant_turns),
          turn_date: chosen.date_ymd || s.start_date || new Date().toISOString().slice(0, 10),
          compaction_before: Boolean(chosen.compaction_before),
          has_next_human_turn: Boolean(chosen.has_next_human_turn),
          next_human_pushback_cue: Boolean(chosen.next_human_pushback_cue)
        });
        madeProgress = true;
      }
    }

    const contribSess = new Set(pickedForPlatform.map((x) => x.session_id));
    const contribProj = new Set(pickedForPlatform.map((x) => String(x.project || "").toLowerCase()));
    funnel[platform].sessions_contributing_turns = contribSess.size;
    funnel[platform].sampled_turns = pickedForPlatform.length;

    const depthDist = { early_1_5: 0, mid_6_20: 0, late_21_plus: 0 };
    const lenDist = { short_3_10: 0, medium_11_40: 0, long_41_plus: 0 };
    const modelDist = {};
    for (const x of pickedForPlatform) {
      depthDist[x.depth_bucket]++;
      lenDist[x.session_length_bucket]++;
      modelDist[x.primary_model] = (modelDist[x.primary_model] || 0) + 1;
    }

    sampleBreakdown[platform] = {
      sampled_turns: pickedForPlatform.length,
      distinct_sessions: contribSess.size,
      distinct_projects: contribProj.size,
      eligible_substantive_turns: funnel[platform].eligible_substantive_turns,
      models: modelDist,
      depth_distribution: depthDist,
      session_length_distribution: lenDist
    };

    sampleItems.push(...pickedForPlatform);
  }

  const outPayload = {
    generated_at: new Date().toISOString(),
    window_days: cfg.days,
    cutoff_ymd: cutoffYmd,
    seed: cfg.seed,
    model_filter_mode: cfg.flagshipOnly ? "flagship_only" : "exclude_mini_and_synthetic",
    sampling_mode: "equal_quota_per_platform",
    total_sampled_turns: sampleItems.length,
    funnel,
    sample_breakdown: sampleBreakdown,
    items: sampleItems
  };

  fs.writeFileSync(sampleOut, JSON.stringify(outPayload, null, 2), "utf8");
  console.log(`Extracted ${sampleItems.length} local turns -> ${sampleOut}`);
  console.log(JSON.stringify({ window_days: cfg.days, cutoff_ymd: cutoffYmd, sample_breakdown: sampleBreakdown }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
