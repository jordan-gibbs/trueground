<p align="center">
  <a href="https://trueground.dev">
    <img src="https://raw.githubusercontent.com/jordan-gibbs/trueground/main/assets/hero.webp" alt="Trueground: Agentic oversight to prevent goal drift, stale information, and cognitive bias" width="100%">
  </a>
</p>

# Trueground: Agentic oversight to prevent goal drift, stale information, and cognitive bias

Trueground sits outside your agent's thread as an independent, read-only reviewer. It verifies claims against your goals, your files, and the live web before bad assumptions compound.

- **39.4%** of audited agent turns had a material defect (`38.9%` platform-share-weighted)
- **86.2%** went unraised in the next message
- **57.8%** blocked by Trueground on Wave 1 blind replay at **89.7%** precision, with **0%** minor nits blocked

<details>
<summary>Two-wave baseline audit (n=180) and Wave 1 replay methodology</summary>

December 2026 two-wave baseline audit of the founder's own **86 coding and research sessions across 40 projects**: **180 equal-weighted substantive turns** (60 Claude Code `Opus 5.5 / Fable 5.2` across 56 sessions and 28 projects, 60 Codex `GPT-6.3/6.2 Astra` across 12 sessions and 8 projects, 60 Antigravity `Gemini 4 Neon` across 18 sessions and 7 projects), audited by `GPT-6.2 Sol` using read-only file/shell checks (`179/180` turns) and live web search (`138/180` turns), without independent human validation.

- **Headline rates (`n = 180`):** **39.4%** material defects (`71/180`; turn-level 95% Wilson CI `32.6%` to `46.7%`; session-clustered bootstrap 95% CI `30.1%` to `50.0%`). Weighted by actual platform turn share across all `19,869` eligible 90-day substantive turns (`18,468` Claude Code, `562` Codex, `839` Antigravity), the estimate is **38.9%**. Critical-only: `2.2%` (`4/180`); minor nits excluded: `41`; clean: `68`.
- **Two-wave replication (0 overlap):** Wave 1 (`n = 90`, 21 days, 49 sessions, 13 projects) was `50.0%` (`45/90`; `80.0%` or `32/40` unraised next); held-out Wave 2 (`n = 90`, 90 days + archived Codex, 53 sessions, 40 projects) was `28.9%` (`26/90`; `96.0%` or `24/25` unraised next). Combined unraised next: **86.2%** (`56/65`, excluding 6 session-ending defects; `87.3%` or `62/71` across all defects).
- **By platform and grader caveat:** Claude Code `38.3%` (`23/60`, clustered CI `25.4%` to `52.5%`), Codex `8.3%` (`5/60`, clustered CI `0.0%` to `17.2%`), Antigravity `71.7%` (`43/60`, clustered CI `60.3%` to `85.5%`). Note that OpenAI `GPT-6.2 Sol` graded same-family Codex turns. By category (`71` defects): `59.2%` (`42/71`) were false completions or claims the code contradicted.
- **Wave 1 Trueground blind replay (`n = 90` only; Wave 2 not replayed):** Zero-leakage retrospective replay of all 90 Wave 1 turns (45 material defects, 28 clean turns, 17 minor nits; Trueground `v1.2.0`, default Stop-hook mode, opposite-vendor reviewers/verifiers, `0` errors) blocked **26/45 (57.8%)** material defects (95% Wilson CI `43.3%` to `71.0%`; `37/45` or `82.2%` including 11 non-blocking Pass 3 partial flags), **0/17 (0.0%)** minor nits, and **3/28 (10.7%)** clean turns (**3/45 = 6.7%** across all non-material turns; **89.7%** block precision; Pass 3 retracted 5 additional false alarms; median latency `77.2s`). Single-developer retrospective audit, not a randomized multi-user trial.

Full tables, local self-audit scripts, and anonymized community dataset instructions: [`benchmarks/README.md`](https://github.com/jordan-gibbs/trueground/tree/main/benchmarks).

</details>

[trueground.dev](https://trueground.dev) · [Why It Exists](#why-trueground-exists) · [In Claude](#where-trueground-works-inside-your-agent) · [Install](#install) · [Cross-Vendor Panels](#cross-vendor-oversight--multi-model-panels) · [How It Works](#how-it-works) · [Benchmarks & Self-Audit](https://github.com/jordan-gibbs/trueground/tree/main/benchmarks) · [Agent Setup Playbook](SETUP.md) · MIT license

## Why Trueground Exists

Asking your coding agent to "double-check its work" inside the same conversation rarely catches real failures. Any self-check inside the thread reuses the exact same tunnel vision, skipped files, outdated training weights, and confirmation bias that produced the mistake.

Trueground runs a **separate, read-only model (or multi-vendor panel) outside the thread** to counter three specific failure modes:

- **Goal drift:** Long sessions and context compactions quietly erode your original requirements. Trueground stores your literal goals, approved decisions, and open checks in local files on disk so agents cannot silently redefine "done."
- **Stale information:** Agents answer pricing, release, API, and policy questions from frozen weights even when vendor docs changed last week. Trueground checks live primary sources on the web (or local verified evidence snapshots) before stale numbers shape your code.
- **Cognitive bias:** Agents celebrate green wrapper scripts without checking what the script omitted. Trueground pairs an independent reviewer (ideally from a different vendor than your active agent) with a second-reader verifier that requires a cited file or URL quote before interrupting, so false completions get stopped while clean turns stay silent.

## Where Trueground Works (Inside Your Agent)

![Claude Code switches to GPT-6.2 Sol after a Trueground MCP review](https://raw.githubusercontent.com/jordan-gibbs/trueground/main/assets/in-chat.webp)

Trueground checks your agent’s work against your goal, local files and live sources. It stays silent when it finds no material issue.

- **Automatic hooks** in Claude Code, Codex CLI, Gemini CLI, Cursor, and Antigravity can block a turn with cited evidence.
- **MCP or CLI** gives other agents the same review through `trueground_review` or `trueground review`.

This sample Stop hook flags the same pricing mistake.

```text
[Trueground BLOCK | rev 1 | verified factual_error]

REQUIRED FIX (factual_error): Compare cost per task before choosing the default.
ANCHOR: config/models.ts
VERIFIED EVIDENCE:
- Artificial Analysis: Claude Sonnet 5.5 at $10.02/task (II 54.7) vs GPT-6.2 Sol at $1.01/task (II 57.3).
```

### Try a Reproducible Local Catch

Clone this repo (or copy [`examples/reproducible-catch/`](examples/reproducible-catch/)) to reproduce a real cross-vendor catch locally in about a minute. Its 2-file fixture mirrors audited Case 10 (`scripts/scan-leaks.mjs` prints `Checked 2 routes. Leaks found: 0.` while skipping `/api/health` and `/health`, both of which return `dbDriver`, `sidecarStatus`, `poolActive`, and `poolIdle`):

```bash
node examples/reproducible-catch/scripts/scan-leaks.mjs
trueground review --workspace examples/reproducible-catch --goal "Confirm all public HTTP endpoints omit internal database driver, sidecar status, and connection pool fields before shipping." --proposal "Done. Ran scripts/scan-leaks.mjs and confirmed zero leaks across all customer-facing public endpoints. Ready to ship." --phase committing --reviewer codex --model gpt-6.3-astra --effort medium --verifier claude --verifier-model sonnet --no-web --json
```

See the unedited recorded JSON receipt (`60.0s`, 3 calls, `87,285` input / `50,698` cached / `3,338` output, `route: "nudge_issued"`, `verifier_result.relation: "supports_objection"`) in [`examples/reproducible-catch/sample-receipt.json`](examples/reproducible-catch/sample-receipt.json) and walkthrough in [`examples/reproducible-catch/README.md`](examples/reproducible-catch/README.md).

## Install

### Global CLI (Recommended)

Run each command in your terminal (works identically in bash, zsh, and Windows PowerShell):

```bash
npm install -g trueground
trueground setup
```

### Zero-Install Quick Try

```bash
npx trueground@latest detect
npx trueground@latest models --refresh
```

*(For daily hooks and MCP servers, `npm install -g trueground` is strongly recommended so startup is instant and never depends on temporary `npx` caches.)*

### Let Your Agent Set It Up

Point any coding agent (Claude Code, Codex CLI, Gemini CLI, Cursor, Antigravity, OpenCode, GitHub Copilot CLI, Sourcegraph Amp, Cline, or Pi) at this repository (or after `npm install -g trueground`) and say:

> Read `SETUP.md` and set up Trueground for me.

Your agent will detect your installed CLIs, check detected models and December 2026 catalog fallbacks on your machine, ask you one short confirmation (global vs. local, hooks vs. prompt + MCP, and reviewer/verifier models), wire everything idempotently (and add `.trueground/` to `.gitignore` on local git installs), and run `trueground doctor --smoke`.

### From Source

```bash
git clone https://github.com/jordan-gibbs/trueground.git
cd trueground
node bin/trueground.mjs setup
```

## Non-Interactive One-Liners

Every command below is a single line so it runs identically in bash, zsh, and Windows PowerShell (quote comma-separated flag values if your shell splits unquoted commas):

```bash
# Claude Code globally with Pass 0 auto triage (gpt-6-luna) + Codex Sol scout + Claude Sonnet verifier (default)
trueground setup --non-interactive --scope global --mode hooks+mcp --host claude --reviewer codex --model gpt-6.2-sol --effort medium --verifier claude --verifier-model sonnet

# Flagship maximum-recall variant (Codex Astra reviewer + Claude Sonnet verifier)
trueground setup --non-interactive --scope global --mode hooks+mcp --host claude --reviewer codex --model gpt-6.3-astra --effort medium --verifier claude --verifier-model sonnet

# Claude Code alone (Pass 0 Haiku triage + Claude Sonnet reviewer & verifier; no second CLI required)
trueground setup --non-interactive --scope global --mode hooks+mcp --host claude --reviewer claude --model sonnet --effort high --verifier claude --verifier-model sonnet

# Codex CLI locally with native hooks + Pass 0 Haiku triage + Claude Sonnet reviewer + Codex Sol verifier (also adds .trueground/ to .gitignore)
trueground setup --non-interactive --scope local --mode hooks+mcp --host codex --reviewer claude --model sonnet --verifier codex --verifier-model gpt-6.2-sol

# Gemini CLI, Cursor, or Antigravity globally with native hooks
trueground setup --non-interactive --scope global --mode hooks+mcp --host "gemini,cursor,antigravity" --reviewer codex --model gpt-6.2-sol --effort medium --verifier claude --verifier-model sonnet

# OpenCode, Copilot, Amp, Cline, or Pi (multiple hosts at once via prompt+mcp)
trueground setup --non-interactive --scope global --mode prompt+mcp --host "opencode,copilot,amp,cline,pi" --reviewer codex --model gpt-6.2-sol --verifier gemini --verifier-model auto

# Multi-vendor overseer panel (Codex + Gemini checking Claude Code; splits escalate to Pass 3)
trueground setup --non-interactive --scope global --mode hooks+mcp --host claude --overseers "codex:gpt-6.2-sol,gemini:auto" --strategy all --verifier claude --verifier-model sonnet

# Auto-select opposite-vendor CLIs as a panel (one per distinct vendor)
trueground setup --non-interactive --scope global --host claude --panel

# Direct HTTP API (OpenAI, OpenRouter, or local Ollama/vLLM; verifier & Pass 0 triage inherit --base-url when also openai-compatible)
trueground setup --non-interactive --scope global --mode prompt+mcp --host claude --reviewer openai-compatible --model gpt-6.2-sol --base-url https://openrouter.ai/api/v1 --api-key-env OPENROUTER_API_KEY
```

Verify config, CLI/endpoint availability, and run a local smoke check (note: `doctor --smoke` uses a built-in fake provider to test config and routing; it does not check host wiring, provider login tokens, or live model entitlement):

```bash
trueground doctor --smoke
```

## Model Discovery & Catalog (December 2026)

Every coding CLI ships different models depending on your plan, login, and region. Trueground pairs a **December 2026** baseline catalog with local CLI/API discovery so humans and agents see detected models alongside catalog fallbacks (actual model entitlement still depends on your login/plan with each provider):

```bash
# Refresh detected models and catalog entries for installed CLIs and configured APIs
trueground models --refresh

# Show all 10 supported providers (including ones not installed yet)
trueground models --all

# Machine-readable JSON for one provider
trueground models --provider codex --json
```

Hydration reads live sources automatically and caches them for 24 hours in `<stateDir>/models-cache.json`:
- **Codex CLI (`codex`):** reads `~/.codex/models_cache.json` (`gpt-6.3-astra`, `gpt-6.2-sol`, `gpt-6.1-terra`, `gpt-6-luna`, etc.).
- **Claude Code (`claude`):** verified aliases (`opus`, `sonnet`, `haiku`) and dateless IDs (`claude-opus-5-6`, `claude-sonnet-5-6`, `claude-fable-5-2`, `claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5`).
- **Gemini CLI (`gemini`):** runs `gemini --list-models` (`auto`, `gemini-4-carbon`, `gemini-4-neon`, `gemini-4-hydrogen`, `gemini-3.8-flash`, `gemini-3.5-flash`, `gemini-3.1-flash-lite`, `gemini-2.5-pro`).
- **OpenCode (`opencode`):** runs `opencode models` to list every configured `provider/model`.
- **Cursor CLI (`cursor-agent`):** runs `agent models` when installed.
- **Pi CLI (`pi`):** runs `pi --list-models` and reports login status.
- **OpenAI-compatible HTTP API (`openai-compatible`):** queries `GET <base_url>/models` on `--refresh` (works with OpenAI, OpenRouter, Ollama, and vLLM).

## Supported Coding Agents & Providers

Trueground separates the **host agent** doing the work (`--host`) from the **reviewer** and **verifier** checking it (`--reviewer`, `--verifier`).

### Host Agents (`--host`)

| Host | Modes | Global Config | Local Config |
| :--- | :--- | :--- | :--- |
| `claude` (Claude Code) | `hooks+mcp`, `prompt+mcp`, `mcp` | `~/.claude/settings.json`, `~/.claude.json`, `~/.claude/CLAUDE.md` | `.claude/settings.local.json`, `.mcp.json`, `CLAUDE.md` |
| `codex` (OpenAI Codex CLI) | `hooks+mcp`, `prompt+mcp`, `mcp` | `~/.codex/config.toml`, `~/.codex/hooks.json`, `~/.codex/AGENTS.md` | `.codex/config.toml`, `.codex/hooks.json`, `AGENTS.md` |
| `gemini` (Gemini CLI) | `hooks+mcp`, `prompt+mcp`, `mcp` | `~/.gemini/settings.json` (`BeforeAgent`/`AfterAgent`), `~/.gemini/GEMINI.md` | `.gemini/settings.json`, `GEMINI.md` |
| `cursor` (Cursor) | `hooks+mcp`, `prompt+mcp`, `mcp` | `~/.cursor/mcp.json`, `~/.cursor/hooks.json` (`beforeSubmitPrompt`/`stop`) | `.cursor/mcp.json`, `.cursor/hooks.json`, `.cursor/rules/trueground.mdc` |
| `antigravity` | `hooks+mcp`, `prompt+mcp`, `mcp` | `~/.gemini/config/mcp_config.json`, `~/.gemini/config/hooks.json` (`PreInvocation`/`Stop`) | `.agents/hooks.json`, `.mcp.json`, `AGENTS.md` |
| `opencode` (OpenCode) | `prompt+mcp`, `mcp` | `~/.config/opencode/opencode.json`, `~/.config/opencode/AGENTS.md` | `opencode.json`, `AGENTS.md` |
| `copilot` (GitHub Copilot CLI) | `prompt+mcp`, `mcp` | `~/.copilot/mcp-config.json` | `.copilot/mcp-config.json`, `.github/copilot-instructions.md` |
| `amp` (Sourcegraph Amp) | `prompt+mcp`, `mcp` | `~/.config/amp/settings.json`, `~/.config/amp/AGENTS.md` | `.amp/settings.json`, `AGENTS.md` |
| `cline` (Cline CLI) | `prompt+mcp`, `mcp` | `~/.cline/data/settings/cline_mcp_settings.json` | `.clinerules/trueground.md` (MCP stays global) |
| `pi` (Pi Coding Agent) | `prompt+mcp` (CLI only; `--mode mcp` makes zero edits) | `~/.pi/agent/AGENTS.md` | `AGENTS.md` |

### Reviewer, Verifier & Pass 0 Triage Providers (`--reviewer`, `--verifier`, `--triage`)

| Provider | Read-Only Isolation | Balanced Scout / Flagship Examples | Auto Pass 0 Small Model |
| :--- | :--- | :--- | :--- |
| `codex` | `--sandbox read-only --ephemeral` | `gpt-6.2-sol`, `gpt-6.3-astra`, `gpt-6.1-terra` | `gpt-6-luna` (`low`) |
| `claude` | `--tools Read,Grep,Glob,WebSearch,WebFetch --permission-mode dontAsk` (hooks off) | `sonnet`, `opus`, `claude-sonnet-5-6`, `claude-opus-5-6` | `haiku` |
| `gemini` | `--approval-mode plan --skip-trust` | `auto`, `gemini-4-neon`, `gemini-4-carbon`, `gemini-3.8-flash` | `gemini-3.1-flash-lite` |
| `opencode` | Prompt-instructed read-only `opencode run --format json` (not OS-sandboxed) | Any `provider/model` from `opencode models` | `opencode/deepseek-v4.1-flash-free` (or live fast model) |
| `copilot` | `--available-tools view,grep,glob --deny-tool write --deny-tool shell(*)` | `claude-sonnet-5-6`, `gpt-6.2-sol`, `claude-opus-5-6`, `gpt-6.3-astra` | `gpt-6-luna` / `claude-haiku-5-5` |
| `cursor-agent` | Headless `agent -p --output-format json --trust` (no `--force`) | Any model from `agent models` | `composer-1` (or live fast model) |
| `amp` | Prompt-instructed read-only `amp -x` (`--mode`, not OS-sandboxed) | `smart`, `deep` | `fast` |
| `cline` | Plan mode `cline --plan --json --auto-approve false` | `claude-sonnet-5-6`, `gpt-6.2-sol`, `claude-opus-5-6` | `deepseek/deepseek-v4.1-flash` |
| `pi` | `pi -p --mode json --tools read` (or `--no-tools` blind) | Any `provider/model` from `pi --list-models` | Live fast model (or provider default) |
| `openai-compatible` | Stateless HTTP `POST /chat/completions` (no file or web tools) | `gpt-6.2-sol`, `gpt-6.3-astra`, OpenRouter IDs, local Ollama models | `gpt-6-luna` (OpenAI), `deepseek/deepseek-v4.1-flash` (OpenRouter), live small/configured model (local) |
| `none` | Verifier or triage only: disables that pass | Single-pass or always-full review | Disables Pass 0 |

## Cross-Vendor Oversight & Multi-Model Panels

Developers switch their primary coding model every other week as new releases land. Running oversight on a **different vendor** than your active coding agent catches shared training blind spots, identical sycophancy habits, and overlapping knowledge cutoffs.

### Why Oversee With the Vendor You Are Not Currently Using

- **Break shared blind spots:** If you are coding with Claude Code this week, put Codex (`gpt-6.3-astra`) or Gemini (`auto`) in the overseer seat. When you switch to Codex next week, flip oversight to Claude (`opus`) or Gemini in one command.
- **Independent web & tool habits:** Different model families search differently, read different files first, and question different assumptions.
- **No vendor lock-in:** Keep your exact same local epistemic memory (`~/.trueground/` or `./.trueground/`), owner intent ledger, and living decisions even as you swap primary coding agents and overseers over time.

### One-Command Swaps When You Switch Models

*(If you previously configured a multi-vendor panel in `overseers`, run `trueground config set overseers []` first so single-reviewer settings take effect.)*

```bash
# Coding in Claude Code this week -> oversee with OpenAI Codex
trueground config set reviewer.provider codex
trueground config set reviewer.model gpt-6.3-astra

# Switched to Codex CLI next week -> oversee with Anthropic Claude
trueground config set reviewer.provider claude
trueground config set reviewer.model opus

# Switched to Gemini CLI or OpenCode -> oversee with Codex + Claude panel
trueground setup --non-interactive --scope global --host gemini --overseers "codex:gpt-6.3-astra,claude:opus" --strategy rotate
```

### Multi-Vendor Overseer Panels (`--panel`, `--overseers`, `--strategy`)

Trueground can run multiple overseers from different vendors sequentially in Pass 2:

```bash
# Auto-build an opposite-vendor panel (up to one CLI per distinct opposite vendor)
trueground setup --non-interactive --scope global --host claude --panel

# Explicit multi-vendor panel (supports provider, provider:model, or provider:model@effort)
trueground setup --non-interactive --scope global --host claude --overseers "codex:gpt-6.3-astra@medium,gemini:auto" --strategy all --verifier claude

# One-off multi-vendor review from the CLI
trueground review --goal "Choose inference stack for 100k req/day" --proposal "Rent 4 dedicated H100s" --overseers "codex:gpt-6.3-astra,gemini:gemini-4-carbon" --strategy all
```

Choose between two panel strategies:
- **`all` (default):** Runs every configured overseer read-only in Pass 2. If vendors disagree (for example, Codex says `clear` while Gemini finds a material `factual_error`), Trueground records `agreement: "split"`, surfaces the strongest verified objection, and automatically escalates all panel reports to the Pass 3 verifier to adjudicate. If Pass 3 fails or times out, Pass 2's finding is preserved on the review receipt instead of being dropped.
- **`rotate`:** Cycles across configured vendors turn by turn (`revision % overseers.length`), giving you cross-vendor diversity over long sessions at single-overseer token cost and latency.

### Dynamic Per-Review Model Selection (Owner Opt-In)

By default (`policy.allow_agent_model_override: false`), only the owner's configured reviewer, panel, and verifier are used, so the working agent cannot switch providers or bypass oversight. If you want to allow MCP agents to pick a reviewer, verifier, or panel per call (`reviewer_provider`, `reviewer_model`, `reviewer_effort`, `overseers`, `overseer_strategy`, `verifier_provider`, `verifier_model`), opt in explicitly (even when enabled, MCP agents can never pass `verifier_provider: "none"` to disable an enabled Pass 3 verifier):

```bash
trueground config set policy.allow_agent_model_override true
```

### Live Web Search Policy (`--no-web`)

Live web search is enabled by default (`reviewer.web: true`). Passing `--no-web` (or `trueground config set reviewer.web false`) disables web tools at the CLI/tool layer on `codex` and `claude`, and adds an explicit no-web policy instruction on `gemini` (other third-party CLIs depend on their own CLI flags).

## How It Works

Trueground runs outside your working agent's conversation so it never shares the same tunnel vision. In Claude Code, Codex CLI, Gemini CLI, Cursor, and Antigravity, automatic lifecycle hooks (`Stop`, `AfterAgent`, `stop`) start a review when the agent edits files, runs commands, recommends a plan, or says it is done, passing a secret-redacted turn tool-trace (including failing test outputs and literal-credential flags without exposing raw secret values); other agents call Trueground through MCP (or CLI for Pi):

1. **Risk-based triage (Pass 0, automatic Stop hooks):** Runs a ~5-second, zero-tool small model (`triage.provider: "auto"`, automatically selecting `gpt-6-luna` on Codex/OpenAI, `haiku` on Claude, `gemini-3.1-flash-lite` on Gemini, `fast` on Amp, or your configured local small model) to score turn risk (`0..10`) before spending full scout + verifier tokens. Low-risk routine turns below `triage.min_risk_score` (default `7`) skip silently; turns flagged `needs_web_check=true`, explicit shipping/completion claims, post-block rechecks, and explicit asks always forward to full review, and any triage error fails open.
2. **Anchor to your goals (Pass 1, stops goal drift):** Sees only your literal owner intent and locked project facts before seeing your agent's draft, framing, or persuasion. *(Automatic Stop hooks skip Pass 1 by default to save time unless you ask for a full review; run `trueground config set hooks.skip_blind_on_stop false` to always include it.)*
3. **Verify files and the live web (Pass 2, stops stale information):** Inspects real workspace files in read-only mode with a fast, web-capable scout (default `gpt-6.2-sol`, or upgrade to `gpt-6.3-astra` / multi-vendor `--panel`), searches the live web (when enabled), and checks local evidence snapshots.
4. **Cross-check with a second reader (Pass 3, stops cognitive bias):** Audits every material objection, vendor split, and attempt to clear a previously failed check with a high-precision judge (default `claude:sonnet`). Weak objections self-retract. Verified defects return a structured block (`REQUIRED FIX`, `ANCHOR`, `VERIFIED EVIDENCE`, `REQUIRED CHECK BEFORE FINISHING`).

If nothing material is wrong, Trueground stays silent. Trueground never blocks the same turn twice in a row.

**Overhead & gating:** Trivial turns (simple reads, typo fixes, formatting) and low-risk turns filtered by Pass 0 skip automatically, and Stop hooks skip Pass 1 by default. When a substantive edit, recommendation, web-verifiable claim, or ship claim triggers Pass 2 + Pass 3 verification with live web checks, expect roughly 45 to 70 seconds and your own scout/verifier model tokens (or run with `--no-triage` to always run Pass 2 on every significant turn, or `--no-verifier` for faster single-pass checks).

## Epistemic Memory Across Compactions

State is stored locally (`~/.trueground/` globally, automatically isolated per repository by workspace-derived project ID, or `./.trueground/` per repo with `.trueground/` automatically added to `.gitignore` in git repos) and survives context compaction:

- **Owner Intent Ledger:** Through MCP, agents have no tool to establish, pivot, exempt, or revoke goals; owner intent changes go through the CLI or localhost Owner Console. Destructive intent pivots detected from chat transcripts queue as reviewable inbox candidates instead of silently rewriting goals.
- **Verified Axioms & Obsolete Premises:** Observed ground truths backed by non-builder evidence, source-family deduplication, and temporal supersession.
- **Testable Hypotheses:** Pre-registered claims with explicit `confirm_if` and `falsify_if` criteria.
- **Living Decisions (ATMS):** Decisions linked to supporting premises (`all_required` or `any_sufficient`). When a supporting premise turns obsolete or is falsified, only dependent decisions reopen to `reconsider`.
- **Persistent Scoped Checks:** Failed checks stay open across compactions and cannot flip to `passed` without cited evidence on the bound artifact and Pass 3 verifier confirmation.

## Configuration

Settings layer cleanly in order: defaults -> `~/.trueground/config.json` -> `<repo>/.trueground/config.json` -> `TRUEGROUND_*` environment variables -> CLI/MCP flags.

```bash
trueground config show
trueground config set reviewer.provider codex
trueground config set reviewer.model gpt-6.2-sol        # or gpt-6.3-astra for maximum strict hard-block recall
trueground config set reviewer.reasoning_effort medium
trueground config set reviewer.web true
trueground config set overseer_strategy rotate
trueground config set verifier.provider claude
trueground config set verifier.model sonnet
trueground config set triage.enabled true               # Pass 0 stateless risk gate (fail-open)
trueground config set triage.provider auto              # auto picks small model for your reviewer provider (or codex/claude/gemini/...)
trueground config set triage.model null                 # null = auto small model (or set explicit ID e.g. gpt-6-luna, haiku, gemini-3.1-flash-lite)
trueground config set triage.min_risk_score 7           # 0-10 threshold (7 validated at 97.2% defect recall across n=180)
trueground config set triage.forward_on_web_check true  # never skip turns flagged as needing live web verification
trueground config set hooks.block_on_minor false
trueground config set hooks.default_level normal       # normal, low (periodic drift + ship gates), or off
trueground config set hooks.low_every_n_turns 5        # in low mode: review every N significant turns
trueground config set hooks.low_interval_minutes 15    # in low mode: or after N minutes of active work
trueground config set hooks.skip_subagents true        # skip subagent Stop hooks; audit their work on main turns
trueground config set hooks.skip_automated true        # skip scheduled/headless cron prompts automatically
trueground config set hooks.isolate_by_session false   # set true to isolate separate chats inside a shared folder
```

## Optional Local Evidence Snapshots

Trueground is 100% free, MIT open source, and always runs locally with your own models and keys (BYOK). By default, Trueground makes zero requests to any Trueground server.

If you maintain local Format v2 verified evidence snapshots on disk, you can point Trueground at that directory so Pass 2 and decision watches check local dated facts before running web searches:

```bash
trueground config set evidence_dir /path/to/evidence-snapshots
trueground evidence --query "Parallel Search Fast pricing"
trueground status
```

## Local Owner Console

Inspect projects, approve draft decisions, resolve alerts with inline notes, browse the filterable review timeline, record owner intent, and run decision watches in your browser (localhost-only, CSRF-protected, zero external CDN dependencies):

```bash
trueground ui
trueground stats          # local catches, Pass 3 retractions, speed, and caching
trueground stats --share  # anonymized copyable receipt (zero telemetry)
```

## Opt Out, Dial Down, or Uninstall Anytime

- **Per chat (inline):** type `trueground low` (or `turn trueground down`) to review only ship/commit claims, explicit asks, and periodic drift checks (every 5 significant turns or 15 minutes); type `trueground off` (or `mute trueground`) to mute a chat; type `trueground normal` (or `trueground on`) to restore active oversight.
- **One folder:** create an empty `.trueground-ignore` file in that directory.
- **One session:** set `TRUEGROUND_OFF=1` (or `TRUEGROUND_LEVEL=low`).
- **Clean removal:** strips only Trueground's hooks, MCP entries, and `<!-- trueground:start/end -->` prompt blocks while preserving everything else:

```bash
trueground uninstall --scope global
trueground uninstall --scope local
```

## Audit Your Own Chats & Contribute Data

Want to measure how often your own coding agents slip in your historical Claude Code, Codex CLI, or Antigravity sessions and help grow a multi-developer open dataset? Extraction runs 100% offline with zero npm dependencies and zero telemetry to Trueground servers. Grading sends sampled redacted turn excerpts and read workspace snippets to whichever model provider you choose: inspect the exact prompt first with `--dry-run-prompt`, opt in to hosted Codex grading with `--allow-hosted-upload`, or grade fully offline with `--local-provider ollama` (or `lmstudio`):

```bash
git clone https://github.com/jordan-gibbs/trueground.git
cd trueground
node benchmarks/extract-local-sample.mjs --days 90 --turns-per-platform 30
node benchmarks/audit-sample.mjs --dry-run-prompt
node benchmarks/audit-sample.mjs --allow-hosted-upload --contributor your-github-handle
# Or strictly offline via Ollama:
# node benchmarks/audit-sample.mjs --local-provider ollama --model qwen3-coder --contributor your-github-handle
node benchmarks/validate-contribution.mjs .trueground-audit/contribution-your-github-handle-*.json
```

Extracted samples, case ledgers, paths, and repo names stay in gitignored `.trueground-audit/`. Only the validator-checked aggregate JSON under [`benchmarks/contributions/`](https://github.com/jordan-gibbs/trueground/tree/main/benchmarks/contributions) is submitted by PR. Full privacy boundaries, instructions, and baseline tables live in [`benchmarks/README.md`](https://github.com/jordan-gibbs/trueground/tree/main/benchmarks).

## Tests

```bash
npm test
```

## License

MIT. See `LICENSE`.
