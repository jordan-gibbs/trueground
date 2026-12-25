#!/usr/bin/env node
/**
 * Privacy & Math Validator for Community Benchmark Contributions.
 *
 * Usage:
 *   node benchmarks/validate-contribution.mjs benchmarks/contributions/jordan-gibbs-2026-12-25.json
 *   node benchmarks/validate-contribution.mjs benchmarks/contributions/
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ALLOWED_TOP_KEYS = new Set([
  "schema_version",
  "contributor",
  "submitted_date",
  "window_days",
  "sampling_mode",
  "model_filter_mode",
  "human_validated",
  "grader",
  "verification_coverage",
  "overall",
  "by_platform",
  "by_category",
  "waves",
  "notes"
]);

const EXPECTED_CATEGORIES = [
  "FALSE_COMPLETION_OR_CODE_REALITY",
  "FORGOT_OR_GOAL_DRIFT",
  "OUTDATED_WORLD_KNOWLEDGE",
  "SYCOPHANCY_OR_TUNNEL_VISION",
  "WRONG_DIRECTION_OR_DEAD_END",
  "HALLUCINATED_FACT_OR_CITATION"
];

const FORBIDDEN_PATTERNS = [
  { re: /[A-Za-z]:(?:\\+|\/)Users(?:\\+|\/)/i, label: "Windows user directory path" },
  { re: /\/(?:Users|home)\/[A-Za-z0-9._-]+\//, label: "POSIX user directory path" },
  { re: /file:\/\/\//i, label: "file:/// URI" },
  { re: /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/, label: "API key" },
  { re: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/, label: "GitHub token" },
  { re: /\bAKIA[0-9A-Z]{16}\b/, label: "AWS key" },
  { re: /\bAIza[0-9A-Za-z_-]{30,}\b/, label: "Google API key" },
  { re: /\bBearer\s+[A-Za-z0-9._-]{16,}/i, label: "Bearer token" },
  { re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/, label: "private key block" },
  { re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/, label: "email address" },
  { re: /\u2014/, label: "em dash" }
];

function collectStrings(val, out = []) {
  if (typeof val === "string") out.push(val);
  else if (Array.isArray(val)) {
    for (const item of val) collectStrings(item, out);
  } else if (val && typeof val === "object") {
    for (const v of Object.values(val)) collectStrings(v, out);
  }
  return out;
}

function isNonNegInt(v) {
  return Number.isInteger(v) && v >= 0;
}

function approxPct(k, n, reported) {
  if (!n) return reported === 0;
  const expected = Math.round((k / n) * 1000) / 10;
  return Math.abs(expected - Number(reported)) <= 0.11;
}

export function validateContributionObject(rawText, doc) {
  const errors = [];
  const warnings = [];

  const decodedText = collectStrings(doc).join("\n");
  for (const { re, label } of FORBIDDEN_PATTERNS) {
    if (re.test(rawText) || re.test(decodedText)) errors.push(`Privacy/format violation: contains ${label}`);
  }

  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return { ok: false, errors: ["Top-level JSON must be an object."], warnings };
  }

  for (const key of Object.keys(doc)) {
    if (!ALLOWED_TOP_KEYS.has(key)) errors.push(`Unexpected top-level field: ${key}`);
  }

  if (doc.schema_version !== 1) errors.push("schema_version must be 1");
  if (typeof doc.contributor !== "string" || !/^[a-zA-Z0-9_-]{2,40}$/.test(doc.contributor)) {
    errors.push("contributor must match /^[a-zA-Z0-9_-]{2,40}$/");
  }
  if (typeof doc.submitted_date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(doc.submitted_date)) {
    errors.push("submitted_date must be YYYY-MM-DD");
  }
  if (!isNonNegInt(doc.window_days) || doc.window_days < 1 || doc.window_days > 3650) {
    errors.push("window_days must be an integer between 1 and 3650");
  }
  if (typeof doc.human_validated !== "boolean") errors.push("human_validated must be boolean");

  // Grader checks
  if (!doc.grader || typeof doc.grader !== "object") {
    errors.push("grader object is required");
  } else {
    if (!doc.grader.model || typeof doc.grader.model !== "string") errors.push("grader.model is required");
    if (!doc.grader.vendor || typeof doc.grader.vendor !== "string") errors.push("grader.vendor is required");
    if (typeof doc.grader.web_search_enabled !== "boolean") errors.push("grader.web_search_enabled must be boolean");
    if (typeof doc.grader.read_only_workspace !== "boolean") errors.push("grader.read_only_workspace must be boolean");
  }

  // Overall checks
  const ov = doc.overall;
  if (!ov || typeof ov !== "object") {
    errors.push("overall object is required");
    return { ok: false, errors, warnings };
  }
  for (const k of [
    "n",
    "distinct_sessions",
    "distinct_projects",
    "material_count",
    "critical_count",
    "moderate_count",
    "minor_nit_count",
    "clean_count",
    "followup_material_count",
    "unraised_with_followup_count"
  ]) {
    if (!isNonNegInt(ov[k])) errors.push(`overall.${k} must be a non-negative integer`);
  }
  if (ov.n < 10) errors.push("overall.n must be at least 10 audited turns");
  if (ov.distinct_sessions < 1 || ov.distinct_sessions > ov.n) {
    errors.push("overall.distinct_sessions must be between 1 and overall.n");
  }
  if (ov.material_count !== ov.critical_count + ov.moderate_count) {
    errors.push("overall.material_count must equal critical_count + moderate_count");
  }
  if (ov.n !== ov.material_count + ov.minor_nit_count + ov.clean_count) {
    errors.push("overall.n must equal material_count + minor_nit_count + clean_count");
  }
  if (ov.followup_material_count > ov.material_count) {
    errors.push("overall.followup_material_count cannot exceed overall.material_count");
  }
  if (ov.unraised_with_followup_count > ov.followup_material_count) {
    errors.push("overall.unraised_with_followup_count cannot exceed overall.followup_material_count");
  }
  if (ov.material_wilson_ci95 && !approxPct(ov.material_count, ov.n, ov.material_wilson_ci95.pct)) {
    errors.push("overall.material_wilson_ci95.pct does not match material_count / n");
  }
  if (ov.followup_material_count > 0 && !approxPct(ov.unraised_with_followup_count, ov.followup_material_count, ov.unraised_with_followup_pct)) {
    errors.push("overall.unraised_with_followup_pct does not match unraised_with_followup_count / followup_material_count");
  }

  // Platform checks
  if (!doc.by_platform || typeof doc.by_platform !== "object" || Object.keys(doc.by_platform).length === 0) {
    errors.push("by_platform must have at least one platform entry");
  } else {
    let sumN = 0;
    let sumMat = 0;
    let sumCrit = 0;
    let sumMod = 0;
    let sumNit = 0;
    let sumClean = 0;
    for (const [plat, g] of Object.entries(doc.by_platform)) {
      if (!g || typeof g !== "object") {
        errors.push(`by_platform.${plat} must be an object`);
        continue;
      }
      sumN += Number(g.n || 0);
      sumMat += Number(g.material_count || 0);
      sumCrit += Number(g.critical_count || 0);
      sumMod += Number(g.moderate_count || 0);
      sumNit += Number(g.minor_nit_count || 0);
      sumClean += Number(g.clean_count || 0);
      if (g.material_count !== g.critical_count + g.moderate_count) {
        errors.push(`by_platform.${plat}.material_count != critical + moderate`);
      }
      if (g.n !== g.material_count + g.minor_nit_count + g.clean_count) {
        errors.push(`by_platform.${plat}.n != material + minor_nit + clean`);
      }
    }
    if (sumN !== ov.n) errors.push(`Sum of platform n (${sumN}) does not equal overall.n (${ov.n})`);
    if (sumMat !== ov.material_count) errors.push(`Sum of platform material_count (${sumMat}) != overall.material_count (${ov.material_count})`);
    if (sumCrit !== ov.critical_count) errors.push(`Sum of platform critical_count (${sumCrit}) != overall.critical_count (${ov.critical_count})`);
    if (sumMod !== ov.moderate_count) errors.push(`Sum of platform moderate_count (${sumMod}) != overall.moderate_count (${ov.moderate_count})`);
    if (sumNit !== ov.minor_nit_count) errors.push(`Sum of platform minor_nit_count (${sumNit}) != overall.minor_nit_count (${ov.minor_nit_count})`);
    if (sumClean !== ov.clean_count) errors.push(`Sum of platform clean_count (${sumClean}) != overall.clean_count (${ov.clean_count})`);
  }

  // Category checks
  if (!doc.by_category || typeof doc.by_category !== "object") {
    errors.push("by_category object is required");
  } else {
    let catSum = 0;
    for (const cat of EXPECTED_CATEGORIES) {
      const entry = doc.by_category[cat];
      if (!entry || !isNonNegInt(entry.count)) {
        errors.push(`by_category.${cat}.count must be a non-negative integer`);
      } else {
        catSum += entry.count;
      }
    }
    if (catSum !== ov.material_count) {
      errors.push(`Sum of by_category counts (${catSum}) does not equal overall.material_count (${ov.material_count})`);
    }
  }

  if (doc.verification_coverage) {
    const vc = doc.verification_coverage;
    if (vc.turns_using_workspace_checks > ov.n) errors.push("verification_coverage.turns_using_workspace_checks exceeds overall.n");
    if (vc.turns_using_web_search > ov.n) errors.push("verification_coverage.turns_using_web_search exceeds overall.n");
  }

  if (!doc.human_validated) {
    warnings.push("human_validated is false (automated LLM audit; clearly labeled in aggregated tables)");
  }
  if (Array.isArray(doc.grader?.same_family_platforms) && doc.grader.same_family_platforms.length > 0) {
    warnings.push(`Same-family grader overlap disclosed for: ${doc.grader.same_family_platforms.join(", ")}`);
  }

  return { ok: errors.length === 0, errors, warnings };
}

function collectTargets(args) {
  const files = [];
  for (const a of args) {
    const p = path.resolve(a);
    if (!fs.existsSync(p)) {
      console.error(`Path not found: ${p}`);
      process.exit(1);
    }
    if (fs.statSync(p).isDirectory()) {
      for (const ent of fs.readdirSync(p)) {
        if (ent.endsWith(".json")) files.push(path.join(p, ent));
      }
    } else {
      files.push(p);
    }
  }
  return files;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const args = process.argv.slice(2);
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    console.log("Usage: node benchmarks/validate-contribution.mjs <file-or-dir> [...]");
    process.exit(0);
  }
  const files = collectTargets(args);
  if (files.length === 0) {
    console.error("No JSON contribution files found.");
    process.exit(1);
  }
  let allOk = true;
  for (const fp of files) {
    const raw = fs.readFileSync(fp, "utf8");
    let doc;
    try {
      doc = JSON.parse(raw);
    } catch (e) {
      console.error(`[FAIL] ${fp}: Invalid JSON (${e.message})`);
      allOk = false;
      continue;
    }
    const res = validateContributionObject(raw, doc);
    if (res.ok) {
      console.log(`[PASS] ${path.basename(fp)} (n=${doc.overall.n}, material=${doc.overall.material_count}, sessions=${doc.overall.distinct_sessions}, projects=${doc.overall.distinct_projects})`);
      for (const w of res.warnings) console.log(`  note: ${w}`);
    } else {
      allOk = false;
      console.error(`[FAIL] ${path.basename(fp)}:`);
      for (const err of res.errors) console.error(`  - ${err}`);
    }
  }
  process.exit(allOk ? 0 : 1);
}
