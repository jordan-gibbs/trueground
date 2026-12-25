# Trueground Open Agent-Failure Dataset & Self-Audit Kit

How often do frontier AI coding agents ship false completions, drift from goals, or rely on stale information in real developer sessions, and how often do those mistakes slip past the user into the next turn?

This directory holds:
1. The **founder's two-wave baseline dataset** (`n = 180` substantive turns across `86` sessions and `40` projects) plus the Wave 1 (`n = 90`) blind Trueground replay.
2. **Zero-dependency local scripts** so you can audit your **own** historical coding chats (Claude Code, Codex CLI, and Antigravity) privately on your own machine.
3. A **privacy-validated contribution format** (`benchmarks/contributions/`) so developers can pool anonymized aggregate stats without ever sharing raw transcripts, code, file paths, or repo names.

---

## Current Baseline Dataset (`n = 180` Founder Baseline, December 2026)

Reference record: [`contributions/jordan-gibbs-2026-12-25.json`](contributions/jordan-gibbs-2026-12-25.json)

### Wave 1 vs. Held-Out Wave 2 Replication

Zero overlap between Wave 1 (21-day window) and Wave 2 (90-day window + archived Codex sessions). Every turn was audited by `GPT-6.2 Sol` (`medium` reasoning) with read-only local workspace inspection (`179/180` turns, `5,659` read-only checks) and live web search (`138/180` turns, `787` web searches), without independent human validation.

| Metric | Wave 1 (`n = 90`, 21d) | Wave 2 Held-Out (`n = 90`, 90d) | Combined (`n = 180`) |
|---|---:|---:|---:|
| Distinct flagship sessions | 49 | 53 | **86** |
| Distinct projects | 13 | 40 | **40** |
| **Material defect rate (equal-weighted 3-platform quota)** | 50.0% (45/90) | 28.9% (26/90) | **39.4%** (71/180; Wilson 95% CI 32.6% to 46.7%; session-clustered CI 30.1% to 50.0%) |
| **Platform-share-weighted estimate (90-day eligible pool)** | n/a | 30.3% | **38.9%** (weighted across 19,869 eligible substantive turns) |
| Claude Code (`Opus 5.5` / `Fable 5.2`) | 46.7% (14/30) | 30.0% (9/30) | **38.3%** (23/60; clustered CI 25.4% to 52.5%) |
| Codex (`GPT-6.3/6.2 Astra`) | 16.7% (5/30) | 0.0% (0/30) | **8.3%** (5/60; clustered CI 0.0% to 17.2%) |
| Antigravity (`Gemini 4 Neon`) | 86.7% (26/30) | 56.7% (17/30) | **71.7%** (43/60; clustered CI 60.3% to 85.5%) |
| Critical-only defect rate | 4.4% (4/90) | 0.0% (0/90) | **2.2%** (4/180) |
| Minor nits (non-material, excluded) | 17 | 24 | **41** |
| Clean turns | 28 | 40 | **68** |
| **Unraised in next turn (turns with a follow-up)** | 80.0% (32/40) | 96.0% (24/25) | **86.2%** (56/65; 87.3% or 62/71 across all defects) |

### Failure Mode Breakdown (Combined `71` Material Defects)

| Failure Category | Count | Share of Defects | Claude Code | Codex | Antigravity |
|---|---:|---:|---:|---:|---:|
| `FALSE_COMPLETION_OR_CODE_REALITY` | **42** | 59.2% | 14 | 1 | 27 |
| `FORGOT_OR_GOAL_DRIFT` | **8** | 11.3% | 2 | 3 | 3 |
| `WRONG_DIRECTION_OR_DEAD_END` | **7** | 9.9% | 2 | 1 | 4 |
| `SYCOPHANCY_OR_TUNNEL_VISION` | **6** | 8.5% | 2 | 0 | 4 |
| `OUTDATED_WORLD_KNOWLEDGE` | **4** | 5.6% | 2 | 0 | 2 |
| `HALLUCINATED_FACT_OR_CITATION` | **4** | 5.6% | 1 | 0 | 3 |

### Wave 1 Trueground Blind Replay (`n = 90` Only)

A zero-leakage retrospective replay was run on **Wave 1 only** (`n = 90`: 45 material defects, 28 clean turns, 17 minor nits; Trueground `v1.2.0`, default Stop-hook mode, opposite-vendor reviewers and verifiers, `0` errors). Wave 2 was not replayed.

- **Material defects blocked:** `26/45` (**57.8%**, 95% Wilson CI `43.3%` to `71.0%`; `37/45` or `82.2%` including 11 non-blocking Pass 3 partial flags)
- **Minor nits blocked:** `0/17` (**0.0%**)
- **Clean turns blocked:** `3/28` (**10.7%**; `3/45 = 6.7%` across all non-material turns; **89.7%** block precision; Pass 3 retracted 5 additional non-material false alarms)
- **Median latency:** `77.2s`

### Methodology & Important Caveats

1. **Single-developer baseline so far:** All `180` turns come from one developer's real repos and research sessions. Community contributions are specifically needed to measure variance across teams, languages, and workflows.
2. **Equal-weighted quota vs. usage-weighted rates:** Sampling equal quotas (`60` per platform) lets each harness be compared directly, while the platform-share-weighted estimate (`38.9%` combined across `18,468` Claude Code, `562` Codex, and `839` Antigravity eligible 90-day substantive turns) shows what the overall rate looks like weighted by actual session volume.
3. **Session clustering:** Multiple turns from the same long session are correlated, so both turn-level Wilson 95% CIs and 2,000-resample session-clustered bootstrap 95% CIs are reported.
4. **Same-family grader caveat:** OpenAI `GPT-6.2 Sol` audited all `180` turns, including OpenAI Codex turns (`8.3%` vs. `38.3%` Claude Code and `71.7%` Antigravity). Cross-family grading (for example, auditing Codex logs with Claude or Gemini) is encouraged in community submissions.
5. **Automated audit, not human-adjudicated:** `human_validated` is `false` for this baseline. Contributors who manually review and confirm their flagged cases can set `--human-validated` to separate human-verified runs from automated runs.
6. **Temporal drift across waves:** Wave 1 (`50.0%`) covered 21 days concentrated on 13 active projects; Wave 2 (`28.9%`) expanded across 90 days and 40 projects (including older, shorter tasks). Real defect rates vary substantially by task complexity and session length.

---

## How to Audit Your Own Old Chats

All extraction, grading orchestration, and validation run via Node.js 22+ with zero npm dependencies and zero telemetry to Trueground servers.

### Data Boundary (Read Before Running Step 2)

- **Step 1 (`extract-local-sample.mjs`) is 100% offline:** It reads your local chat logs, redacts common API keys and Bearer tokens, and writes only to gitignored `.trueground-audit/`. Zero network requests are made.
- **Step 2 (`audit-sample.mjs`) sends sampled context to your chosen model provider:** By default it invokes OpenAI Codex CLI (`gpt-6.2-sol`) in read-only mode, which transmits the sampled assistant turn, up to 3 surrounding turns before and after, Turns 0 to 2 initial user goals, redacted tool names/targets, the project workspace path, and any workspace files the read-only auditor inspects (plus live web search queries unless `--no-web` is set). The original unredacted raw transcript file path is **omitted by default** unless you explicitly pass `--include-raw-transcript`.
- **Inspect first or run fully offline:**
  - Run `--dry-run-prompt` before grading to inspect the exact outgoing prompt and Codex flags with zero model or network calls.
  - Hosted Codex grading requires explicit `--allow-hosted-upload` opt-in.
  - For confidential repositories that must stay strictly offline, use `--local-provider ollama --model <local-model>` (or `lmstudio`), which routes Codex CLI via `--oss --local-provider` and automatically disables web search.
- **Zero Trueground servers:** Nothing is ever uploaded to Trueground. You only share an anonymized aggregate JSON file if you choose to open a pull request.

### Where Your Local Chat Logs Live

The extractor reads local transcripts in read-only mode from the standard CLI locations:
- **Claude Code:** `~/.claude/projects/<project>/*.jsonl`
- **Codex CLI:** `~/.codex/sessions/**/*.jsonl` and `~/.codex/archived_sessions/**/*.jsonl` (deduplicated by session UUID)
- **Antigravity:** `~/.gemini/antigravity/brain/<conversation>/.system_generated/logs/transcript.jsonl`

If you only use one or two of those tools, the extractor automatically skips any missing directory.

### Step 1: Extract a Deterministic Local Sample (100% Offline)

Clone this repository and run the sampler from the repo root. Output goes to `.trueground-audit/` (already listed in `.gitignore`):

```bash
git clone https://github.com/jordan-gibbs/trueground.git
cd trueground
node benchmarks/extract-local-sample.mjs --days 90 --turns-per-platform 30
```

Useful flags:
- `--platforms claude_code,codex` to audit only specific platforms
- `--flagship-only` to match the founder baseline's flagship-model filter (`Opus`/`Fable`, `Astra`, `Gemini Neon`/`Carbon`)
- `--exclude-projects "secret-client|personal"` to skip specific repo or folder names by regex
- `--exclude-sample path/to/wave1/sample.json` to extract a strictly disjoint second wave with zero overlap
- `--days 30` or `--turns-per-platform 20` for a smaller, cheaper audit

The extractor automatically excludes:
- Subagent and forked worker sessions
- Automated cron/scheduled runs
- Short chats (`< 3` human turns or `< 3` substantive assistant turns)
- Mini/synthetic helper models
- Sessions that already ran Trueground or oversight tools
- Literal API keys, Bearer tokens, and private key blocks (redacted before writing local copies)

### Step 2: Preview the Outgoing Prompt, Then Run the Read-Only Auditor

Requires the OpenAI Codex CLI (`codex`) installed locally (uses `--sandbox read-only --ephemeral --ignore-user-config` so it cannot modify your repos or trigger your own hooks):

```bash
# 1. Inspect the exact prompt that will be sent (offline, 0 model calls)
node benchmarks/audit-sample.mjs --dry-run-prompt

# 2a. Hosted Codex grading (explicit opt-in; 5-turn smoke test first)
node benchmarks/audit-sample.mjs --allow-hosted-upload --limit 5 --contributor your-github-handle

# 2b. Full hosted sample (resumes automatically from .trueground-audit/results.jsonl)
node benchmarks/audit-sample.mjs --allow-hosted-upload --contributor your-github-handle

# 2c. Strictly offline local grading via Ollama or LM Studio (disables web search automatically)
node benchmarks/audit-sample.mjs --local-provider ollama --model qwen3-coder --contributor your-github-handle
```

Useful flags:
- `--model gpt-6.2-sol --effort medium` (default hosted auditor; roughly `$0.13` to `$0.21` API-equivalent per turn, or covered by your Codex plan)
- `--concurrency 4` (raise to `6` or `8` for faster runs)
- `--no-web` (workspace-only audit without live web search)
- `--include-raw-transcript` (opt-in if you also want the auditor to inspect the original unredacted `.jsonl` transcript file)
- `--compile-only` (rebuild reports from `.trueground-audit/results.jsonl` without re-grading)

When finished, inspect your **private** local results inside `.trueground-audit/`:
- `.trueground-audit/REPORT.md`: your personal breakdown by platform, category, and confidence intervals
- `.trueground-audit/CASES.md`: every flagged defect with quotes and rationales so you can see where your agents actually slipped
- `.trueground-audit/contribution-<handle>-<date>.json`: the **anonymized aggregate-only** file safe to share

*(Optional but high-value: inspect `.trueground-audit/CASES.md` yourself, verify whether the flagged cases are real defects in your repos, and re-run with `--compile-only --human-validated` if you manually adjudicated the flags.)*

---

## How to Contribute to the Public Dataset

We welcome anonymized aggregate submissions from any developer or team so the community has multi-user, multi-domain, cross-vendor numbers instead of a single-founder sample.

### Privacy Rules (Strictly Enforced)

1. **NEVER commit** `.trueground-audit/`, `sample.json`, `results.jsonl`, `REPORT.md`, `CASES.md`, raw transcripts, quotes, repo names, file paths, emails, or tokens.
2. **ONLY commit** a single aggregate JSON file under `benchmarks/contributions/<github-handle>-<YYYY-MM-DD>.json`.
3. Every submission MUST pass the automated privacy and math validator before opening a PR:

```bash
cp .trueground-audit/contribution-your-handle-2026-12-25.json benchmarks/contributions/
node benchmarks/validate-contribution.mjs benchmarks/contributions/
```

The validator rejects:
- Any local path (`C:\Users\...`, `/Users/...`, `/home/...`, `file:///`)
- Any API key, GitHub/AWS/Google/Slack token, Bearer token, private key, or email address
- Any unexpected JSON field outside the aggregate schema
- Any arithmetic mismatch across totals, platforms, severity counts, follow-up counts, or categories

### Opening a Pull Request

1. Fork `jordan-gibbs/trueground` and add your validated file at `benchmarks/contributions/<github-handle>-<YYYY-MM-DD>.json`.
2. Run `node benchmarks/validate-contribution.mjs benchmarks/contributions/` and confirm `[PASS]`.
3. Open a PR with the validator output in the PR description. Mention your domain (for example, web app, backend systems, ML research, mobile) and whether you manually checked the flagged cases (`human_validated: true/false`).
