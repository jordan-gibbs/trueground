import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export class TruegroundError extends Error {
  constructor(code, message, exitCode = 1) {
    super(message);
    this.name = "TruegroundError";
    this.code = code;
    this.exitCode = exitCode;
  }
}

export function nowIso() {
  return new Date().toISOString();
}

export function slugifyId(raw, label = "id") {
  const s = String(raw || "").trim();
  if (!s || s.length > 96 || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(s)) {
    throw new TruegroundError(
      "INVALID_ID",
      `${label} must be 1-96 characters of [a-zA-Z0-9._-] starting with alphanumeric.`,
      2
    );
  }
  return s;
}

export function shortHash(text) {
  return crypto.createHash("sha256").update(String(text || ""), "utf8").digest("hex").slice(0, 12);
}

export function sha256(text) {
  return `sha256:${crypto.createHash("sha256").update(String(text || ""), "utf8").digest("hex")}`;
}

export function makeId(prefix) {
  return `${prefix}_${crypto.randomBytes(5).toString("hex")}`;
}

function sleepSync(ms) {
  const arr = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(arr, 0, 0, ms);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === "EPERM";
  }
}

export function resolveContained(rootDir, ...parts) {
  const root = path.resolve(rootDir);
  const target = path.resolve(root, ...parts);
  const rel = path.relative(root, target);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new TruegroundError("PATH_ESCAPE", `Path escapes state directory: ${target}`, 2);
  }
  return target;
}

export function withProjectLock(stateDir, lockName, fn, { timeoutMs = 10_000 } = {}) {
  const locksDir = resolveContained(stateDir, "locks");
  fs.mkdirSync(locksDir, { recursive: true });
  const lockPath = resolveContained(locksDir, `${shortHash(lockName)}.lock`);
  const deadline = Date.now() + timeoutMs;
  let acquired = false;

  while (!acquired) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: nowIso(), lock: lockName }), "utf8");
      fs.closeSync(fd);
      acquired = true;
    } catch (err) {
      if (err && err.code === "EEXIST") {
        try {
          const raw = JSON.parse(fs.readFileSync(lockPath, "utf8"));
          const age = Date.now() - Date.parse(raw.at || "");
          if (!isPidAlive(raw.pid) || (Number.isFinite(age) && age > 120_000)) {
            fs.rmSync(lockPath, { force: true });
            continue;
          }
        } catch {
          // Lock file mid-write or corrupt; retry briefly.
        }
        if (Date.now() >= deadline) {
          throw new TruegroundError("LOCK_TIMEOUT", `Timed out waiting for lock on "${lockName}".`, 3);
        }
        sleepSync(40);
        continue;
      }
      throw err;
    }
  }

  try {
    return fn();
  } finally {
    try {
      fs.rmSync(lockPath, { force: true });
    } catch {
      // Ignore unlock cleanup errors.
    }
  }
}

export function writeJsonAtomic(filePath, obj) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`);
  const payload = `${JSON.stringify(obj, null, 2)}\n`;
  let fd = null;
  try {
    fd = fs.openSync(tmpPath, "wx");
    fs.writeFileSync(fd, payload, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        fs.renameSync(tmpPath, filePath);
        return;
      } catch (err) {
        if ((err.code === "EBUSY" || err.code === "EPERM") && attempt < 5) {
          sleepSync(20);
          continue;
        }
        throw err;
      }
    }
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close failure.
      }
    }
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup failure.
    }
    throw new TruegroundError("STATE_WRITE_FAILED", `Failed to save ${path.basename(filePath)}: ${err.message}`, 1);
  }
}

export function writeTextAtomic(filePath, text) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`);
  let fd = null;
  try {
    fd = fs.openSync(tmpPath, "wx");
    fs.writeFileSync(fd, text, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        fs.renameSync(tmpPath, filePath);
        return;
      } catch (err) {
        if ((err.code === "EBUSY" || err.code === "EPERM") && attempt < 5) {
          sleepSync(20);
          continue;
        }
        throw err;
      }
    }
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close failure.
      }
    }
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup failure.
    }
    throw new TruegroundError("STATE_WRITE_FAILED", `Failed to save ${path.basename(filePath)}: ${err.message}`, 1);
  }
}

export function defaultGlobalStateDir() {
  return path.join(os.homedir(), ".trueground");
}

export function deriveProjectIdFromCwd(cwd) {
  const resolved = path.resolve(cwd || process.cwd());
  const base = path.basename(resolved).replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "workspace";
  const suffix = shortHash(resolved.toLowerCase()).slice(0, 6);
  const raw = `${base}-${suffix}`;
  return /^[a-zA-Z0-9]/.test(raw) ? raw : `p-${raw}`;
}

export function deriveSessionProjectId(baseProjectId, sessionId) {
  const base = String(baseProjectId || "workspace").trim();
  const sid = String(sessionId || "").trim();
  if (!sid || sid === "default") return base;
  const suffix = `s${shortHash(sid).slice(0, 6)}`;
  const trimmed = base.slice(0, Math.max(1, 96 - suffix.length - 1)).replace(/-+$/, "") || "p";
  return `${trimmed}-${suffix}`;
}

// Walk up from cwd to find a local .trueground dir OR the outermost .git repo root inside homedir
// so cd'ing into a nested subdirectory or cloned repo inside data/ml never splinters the parent project.
export function findWorkspaceRoot(cwd) {
  const start = path.resolve(cwd || process.cwd());
  const home = path.resolve(os.homedir()).toLowerCase();
  const tmpRoot = path.resolve(os.tmpdir()).toLowerCase();
  let cur = start;
  let outermostGit = null;
  for (let depth = 0; depth < 8; depth += 1) {
    const curLower = cur.toLowerCase();
    if (curLower === tmpRoot) break;
    const cfgPath = path.join(cur, ".trueground", "config.json");
    if (curLower !== home && fs.existsSync(cfgPath)) {
      let isGlobalCfg = false;
      try {
        const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8").replace(/^\uFEFF/, ""));
        if (parsed?.setup?.scope === "global") isGlobalCfg = true;
      } catch {
        // Treat unreadable config as local candidate.
      }
      if (!isGlobalCfg) {
        return { root: cur, localStateDir: path.join(cur, ".trueground") };
      }
    }
    if (curLower !== home && fs.existsSync(path.join(cur, ".git"))) {
      outermostGit = cur;
    }
    const parent = path.dirname(cur);
    if (parent === cur || curLower === home) break;
    cur = parent;
  }
  return { root: outermostGit || start, localStateDir: null };
}

export function readRawJsonFile(filePath) {
  if (!fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
}

export function resolveStateAndProjectForCwd(cwd, explicitStateDir = null, sessionId = null, configLoader = null) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const lookupState = explicitStateDir ? path.resolve(explicitStateDir) : defaultGlobalStateDir();
  const sidStr = sessionId ? String(sessionId).trim() : null;
  const readCfg = (sd) => {
    if (typeof configLoader === "function") return configLoader(sd);
    try {
      return readRawJsonFile(resolveContained(sd, "config.json")) || {};
    } catch {
      return {};
    }
  };

  // Keep session_id pinned ONLY while cwd stays inside pinned.workspace and isolation mode matches config.
  if (sidStr) {
    const sessPath = resolveContained(lookupState, "sessions.json");
    if (fs.existsSync(sessPath)) {
      try {
        const map = readRawJsonFile(sessPath);
        const pinned = map && typeof map === "object" ? map[sidStr] : null;
        if (pinned && pinned.stateDir && pinned.projectId && pinned.workspace) {
          const rel = path.relative(path.resolve(pinned.workspace), resolvedCwd);
          const insidePinned = !rel.startsWith("..") && !path.isAbsolute(rel);
          if (insidePinned && (!explicitStateDir || path.resolve(pinned.stateDir) === lookupState)) {
            const pinnedCfg = readCfg(pinned.stateDir);
            const wantIsolated = Boolean(pinnedCfg?.hooks?.isolate_by_session) && sidStr !== "default";
            if (Boolean(pinned.isolated_by_session) === wantIsolated) {
              return pinned;
            }
          }
        }
      } catch {
        // Ignore unreadable sessions cache and re-derive cleanly.
      }
    }
  }

  const { root, localStateDir } = findWorkspaceRoot(resolvedCwd);

  let stateDir;
  let cfg;
  let baseProjectId;
  let workspace;
  if (explicitStateDir) {
    stateDir = path.resolve(explicitStateDir);
    cfg = readCfg(stateDir);
    const explicitProj = cfg.default_project && cfg.default_project !== "default" ? cfg.default_project : null;
    baseProjectId = explicitProj || deriveProjectIdFromCwd(root);
    workspace = root;
  } else if (localStateDir) {
    stateDir = localStateDir;
    cfg = readCfg(localStateDir);
    const explicitProj = cfg.default_project && cfg.default_project !== "default" ? cfg.default_project : null;
    baseProjectId = explicitProj || deriveProjectIdFromCwd(root);
    workspace = cfg.default_workspace || root;
  } else {
    stateDir = defaultGlobalStateDir();
    cfg = readCfg(stateDir);
    baseProjectId = deriveProjectIdFromCwd(root);
    workspace = root;
  }

  const wantIsolated = Boolean(cfg?.hooks?.isolate_by_session) && Boolean(sidStr && sidStr !== "default");
  const binding = {
    stateDir,
    projectId: wantIsolated ? deriveSessionProjectId(baseProjectId, sidStr) : baseProjectId,
    workspace
  };

  if (sidStr) {
    try {
      withProjectLock(lookupState, "__sessions__", () => {
        const sessPath = resolveContained(lookupState, "sessions.json");
        let map = {};
        if (fs.existsSync(sessPath)) {
          try {
            map = readRawJsonFile(sessPath) || {};
          } catch {
            map = {};
          }
        }
        map[sidStr] = { ...binding, isolated_by_session: wantIsolated, pinned_at: nowIso() };
        const entries = Object.entries(map);
        if (entries.length > 200) {
          entries.sort((a, b) => String(b[1]?.pinned_at || "").localeCompare(String(a[1]?.pinned_at || "")));
          map = Object.fromEntries(entries.slice(0, 200));
        }
        writeJsonAtomic(sessPath, map);
      });
    } catch {
      // Session pinning cache failure is non-fatal.
    }
  }

  return binding;
}

// Safely persist a Markdown research dossier strictly inside <stateDir>/research/<projectId>/<slug>.md.
export function saveResearchNote(stateDir, projectId, { slug, title, topic = "general", summary = "", markdown = "", sources = [], revision = 0, now = nowIso }) {
  const cleanProj = slugifyId(projectId, "project_id");
  const rawSlug = String(slug || title || "note")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64) || `note-${shortHash(title || now())}`;
  const cleanSlug = /^[a-z0-9]/.test(rawSlug) ? rawSlug : `n-${rawSlug}`;
  const cleanTitle = String(title || cleanSlug).trim();
  const cleanMd = String(markdown || summary || "").trim();
  if (!cleanMd) return null;

  const ts = now();
  const notePath = resolveContained(stateDir, "research", cleanProj, `${cleanSlug}.md`);
  fs.mkdirSync(path.dirname(notePath), { recursive: true });
  const srcList = Array.isArray(sources) ? sources.map((s) => String(s || "").trim()).filter(Boolean) : [];
  const docLines = [
    `# ${cleanTitle}`,
    "",
    `- Project: \`${cleanProj}\``,
    `- Topic: \`${String(topic || "general").trim()}\``,
    `- Updated: ${ts} (rev ${revision})`,
    summary ? `- Summary: ${String(summary).trim()}` : "",
    "",
    cleanMd,
    srcList.length > 0 ? "\n## Sources\n" + srcList.map((u) => `- ${u}`).join("\n") : ""
  ].filter((l) => l !== null);
  writeTextAtomic(notePath, `${docLines.join("\n").trim()}\n`);
  return {
    slug: cleanSlug,
    title: cleanTitle,
    topic: String(topic || "general").trim(),
    summary: String(summary || cleanMd.slice(0, 220)).trim(),
    sources: srcList,
    path: notePath,
    revision,
    updated_at: ts
  };
}

export function makeEmptyProject(projectId, workspace = null, now = nowIso) {
  const ts = now();
  return {
    schema: "trueground.project.v1",
    project_id: projectId,
    workspace: workspace ? path.resolve(workspace) : null,
    created_at: ts,
    updated_at: ts,
    revision: 0,
    intent: {
      events: [],
      active_purposes: [],
      scoped_exceptions: [],
      hypothetical_branches: [],
      scoped_decisions: [],
      revoked_purposes: [],
      reviewer_mistakes: []
    },
    ontology: {
      axioms: [],
      hypotheses: [],
      decisions: []
    },
    checks: [],
    reviews: [],
    inbox: [],
    research_notes: [],
    usage_totals: {
      input_tokens: 0,
      cached_input_tokens: 0,
      output_tokens: 0,
      reasoning_output_tokens: 0,
      provider_cost_usd: 0,
      calls: 0
    },
    conversation_log: [],
    hook_meta: {
      last_reviewed_hash: null,
      last_block_at: null,
      awaiting_recheck: false
    }
  };
}

export function getProjectPath(stateDir, projectId) {
  const clean = slugifyId(projectId, "project_id");
  return resolveContained(stateDir, "projects", `${clean}.json`);
}

const SUPPORTED_PROJECT_SCHEMAS = new Set(["trueground.project.v1", "steelman.project.v3"]);

export function loadProject(stateDir, projectId, { createIfMissing = false, workspace = null, now = nowIso } = {}) {
  const clean = slugifyId(projectId, "project_id");
  const filePath = getProjectPath(stateDir, clean);
  if (!fs.existsSync(filePath)) {
    if (createIfMissing) return makeEmptyProject(clean, workspace, now);
    return null;
  }
  let parsed;
  try {
    parsed = readRawJsonFile(filePath);
  } catch (err) {
    throw new TruegroundError("CORRUPT_STATE", `Project "${clean}" state file is not valid JSON: ${err.message}`, 1);
  }
  if (!parsed || !SUPPORTED_PROJECT_SCHEMAS.has(parsed.schema)) {
    throw new TruegroundError("CORRUPT_STATE", `Project "${clean}" has unsupported schema.`, 1);
  }
  if (parsed.schema !== "trueground.project.v1") {
    parsed.schema = "trueground.project.v1";
  }
  if (parsed.usage_totals && parsed.usage_totals.provider_cost_usd === undefined && parsed.usage_totals.claude_cost_usd !== undefined) {
    parsed.usage_totals.provider_cost_usd = Number(parsed.usage_totals.claude_cost_usd || 0);
  }
  return parsed;
}

export function mutateProject(stateDir, projectId, mutator, { workspace = null, now = nowIso } = {}) {
  const clean = slugifyId(projectId, "project_id");
  return withProjectLock(stateDir, clean.toLowerCase(), () => {
    const doc = loadProject(stateDir, clean, { createIfMissing: true, workspace, now });
    if (workspace && !doc.workspace) {
      doc.workspace = path.resolve(workspace);
    }
    const result = mutator(doc);
    doc.schema = "trueground.project.v1";
    doc.state_version = (doc.state_version || 0) + 1;
    doc.updated_at = now();
    writeJsonAtomic(getProjectPath(stateDir, clean), doc);
    return { doc, result };
  });
}

export function appendEventLog(stateDir, projectId, event) {
  const clean = slugifyId(projectId, "project_id");
  const logPath = resolveContained(stateDir, "projects", `${clean}.events.jsonl`);
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.appendFileSync(logPath, `${JSON.stringify({ at: nowIso(), ...event })}\n`, "utf8");
}

export function listProjects(stateDir) {
  const dir = resolveContained(stateDir, "projects");
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!ent.isFile() || !ent.name.endsWith(".json")) continue;
    const id = ent.name.slice(0, -5);
    try {
      const p = loadProject(stateDir, id);
      if (p) {
        out.push({
          project_id: p.project_id,
          workspace: p.workspace,
          revision: p.revision,
          updated_at: p.updated_at,
          open_inbox: (p.inbox || []).filter((i) => i.status === "open").length,
          failed_checks: (p.checks || []).filter((c) => c.status === "failed").length,
          active_decisions: (p.ontology?.decisions || []).filter((d) => d.status === "active" || d.status === "reconsider").length,
          reconsider_decisions: (p.ontology?.decisions || []).filter((d) => d.status === "reconsider").length,
          axioms_count: (p.ontology?.axioms || []).filter((a) => a.status === "active").length,
          hypotheses_open: (p.ontology?.hypotheses || []).filter((h) => h.status === "open" || h.status === "testing").length
        });
      }
    } catch {
      // Skip unreadable project entry.
    }
  }
  return out.sort((a, b) => String(b.updated_at || "").localeCompare(String(a.updated_at || "")));
}
