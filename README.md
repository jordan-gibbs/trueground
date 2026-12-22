<p align="center">
  <a href="https://trueground.dev">
    <img src="assets/hero.webp" alt="Trueground: Stop letting your agent grade its own work." width="100%">
  </a>
</p>

# Trueground: Stop letting your agent grade its own work.

Trueground puts a second frontier model outside the chat. It reads your goals, your actual files, and the live web, then tells you what your agent got wrong before you build on it.

In our December 2026 survey of frontier models (GPT-6.3 Astra, Claude Opus 5.5 / Fable 5.2, and Gemini 4 Neon; 90 equal-weighted substantive turns across 49 real sessions, audited by GPT-6.2 Sol):
- **50.0%** of agent turns had a material defect (45/90, 95% CI 39.9% to 60.1%)
- **82.2%** of those defects were not raised in the user's next message (37/45)
- **64.4%** of those defects were false completions or claims the code contradicted (29/45)

[trueground.dev](https://trueground.dev) · [Full Audit](https://trueground.dev/#study) · [Install](#install) · [Cross-Vendor Panels](#cross-vendor-oversight--multi-model-panels) · [How It Works](#how-it-works) · [Agent Setup Playbook](SETUP.md) · MIT license

## What a Catch Looks Like

![Audited production leak scan: tunnel vision versus outside review with Trueground](assets/in-chat.webp)

When your coding agent skips a check, contradicts the actual files, forgets an earlier rule, or cites stale web facts, Trueground blocks before the turn completes and hands back a structured fix:

```text
Trueground blocked this response on a verified defect.

REQUIRED FIX (factual_error):
  The production leak scan skipped /api/health and /health. Both are public and return database driver and pool counts.
ANCHOR: src/routes/health.mjs:18
VERIFIED EVIDENCE:
  - src/routes/health.mjs:18: "res.json({ ok: true, driver: db.driver, pool: db.poolStats() })"
REQUIRED CHECK BEFORE FINISHING:
  Request both /api/health and /health and confirm internal database fields are removed before replying.
```

If nothing material is wrong, Trueground stays silent.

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

Your agent will detect your installed CLIs, hydrate the actual usable models on your machine, ask you one short confirmation (global vs. local, hooks vs. prompt + MCP, and reviewer/verifier models), wire everything idempotently, and run `trueground doctor --smoke`.

### From Source

```bash
git clone https://github.com/jordan-gibbs/trueground.git
cd trueground
node bin/trueground.mjs setup
```

## Non-Interactive One-Liners

```bash
# Claude Code globally with Codex Astra reviewer + Claude verifier
trueground setup --non-interactive \
  --scope global --mode hooks+mcp --host claude \
  --reviewer codex --model gpt-6.3-astra --effort medium \
  --verifier claude

# Claude Code alone (no second CLI required)
trueground setup --non-interactive \
  --scope global --mode hooks+mcp --host claude \
  --reviewer claude --model opus --effort high \
  --verifier claude --verifier-model sonnet

# Codex CLI locally with Claude Opus 5.6 reviewer + Codex verifier
trueground setup --non-interactive \
  --scope local --mode prompt+mcp --host codex \
  --reviewer claude --model claude-opus-5-6 \
  --verifier codex --verifier-model gpt-6.3-astra

# Cursor, Gemini CLI, OpenCode, Copilot, Amp, Cline, or Pi (multiple hosts at once)
trueground setup --non-interactive \
  --scope global --mode prompt+mcp --host cursor,gemini,opencode,copilot,amp,cline,pi \
  --reviewer codex --model gpt-6.3-astra \
  --verifier gemini --verifier-model auto

# Multi-vendor overseer panel (Codex + Gemini checking Claude Code; splits escalate to Pass 3)
trueground setup --non-interactive \
  --scope global --mode hooks+mcp --host claude \
  --overseers codex:gpt-6.3-astra,gemini:auto --strategy all \
  --verifier claude

# Auto-select all installed opposite-vendor CLIs as a panel
trueground setup --non-interactive --scope global --host claude --panel

# Direct HTTP API (OpenAI, OpenRouter, or local Ollama/vLLM)
trueground setup --non-interactive \
  --scope global --mode prompt+mcp --host claude \
  --reviewer openai-compatible --model gpt-6.2-sol \
  --base-url https://openrouter.ai/api/v1 --api-key-env OPENROUTER_API_KEY
```

Verify wiring and run the local smoke check (uses a built-in fake provider, so it verifies config and routing without calling a live model):

```bash
trueground doctor --smoke
```

## Live Model Hydration (December 2026)

Every coding CLI ships different models depending on your plan, login, and region. Trueground pairs a verified **December 2026** provider catalog with live local hydration so humans and agents see what actually runs on this machine:

```bash
# Hydrate and list usable models for all installed CLIs and configured APIs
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
| `codex` (OpenAI Codex CLI) | `prompt+mcp`, `mcp` | `~/.codex/config.toml`, `~/.codex/AGENTS.md` | `.codex/config.toml`, `AGENTS.md` |
| `gemini` (Gemini CLI) | `prompt+mcp`, `mcp` | `~/.gemini/settings.json`, `~/.gemini/GEMINI.md` | `.gemini/settings.json`, `GEMINI.md` |
| `cursor` (Cursor) | `prompt+mcp`, `mcp` | `~/.cursor/mcp.json` | `.cursor/mcp.json`, `.cursor/rules/trueground.mdc` |
| `antigravity` | `prompt+mcp`, `mcp` | `~/.gemini/antigravity/mcp_config.json` | `.mcp.json`, `AGENTS.md` |
| `opencode` (OpenCode) | `prompt+mcp`, `mcp` | `~/.config/opencode/opencode.json`, `~/.config/opencode/AGENTS.md` | `opencode.json`, `AGENTS.md` |
| `copilot` (GitHub Copilot CLI) | `prompt+mcp`, `mcp` | `~/.copilot/mcp-config.json` | `.copilot/mcp-config.json`, `.github/copilot-instructions.md` |
| `amp` (Sourcegraph Amp) | `prompt+mcp`, `mcp` | `~/.config/amp/settings.json`, `~/.config/amp/AGENTS.md` | `.amp/settings.json`, `AGENTS.md` |
| `cline` (Cline CLI) | `prompt+mcp`, `mcp` | `~/.cline/data/settings/cline_mcp_settings.json` | `.clinerules/trueground.md` + MCP |
| `pi` (Pi Coding Agent) | `prompt+mcp` (CLI) | `~/.pi/agent/AGENTS.md` | `AGENTS.md` |

### Reviewer & Verifier Providers (`--reviewer`, `--verifier`)

| Provider | Read-Only Isolation | Model / Mode Examples (Dec 2026) |
| :--- | :--- | :--- |
| `codex` | `--sandbox read-only --ephemeral` | `gpt-6.3-astra`, `gpt-6.2-sol`, `gpt-6.1-terra`, `gpt-6-luna` |
| `claude` | `--tools Read,Grep,Glob,WebSearch,WebFetch --permission-mode dontAsk` (hooks off) | `opus`, `sonnet`, `haiku`, `claude-opus-5-6`, `claude-sonnet-5-6`, `claude-fable-5-2` |
| `gemini` | `--approval-mode plan --skip-trust` | `auto`, `gemini-4-carbon`, `gemini-4-neon`, `gemini-3.8-flash`, `gemini-3.5-flash` |
| `opencode` | Prompt-instructed read-only `opencode run --format json` (not OS-sandboxed) | Any `provider/model` from `opencode models` |
| `copilot` | `--available-tools view,grep,glob --deny-tool write --deny-tool shell(*)` | `claude-opus-5-6`, `claude-sonnet-5-6`, `gpt-6.3-astra`, `gpt-6.2-sol` |
| `cursor-agent` | Headless `agent -p --output-format json --trust` (no `--force`) | Any model from `agent models` |
| `amp` | Prompt-instructed read-only `amp -x` (`--mode`, not OS-sandboxed) | `deep`, `smart`, `fast` |
| `cline` | Plan mode `cline --plan --json --auto-approve false` | `claude-opus-5-6`, `claude-sonnet-5-6`, `gpt-6.3-astra` |
| `pi` | `pi -p --mode json --tools read` (or `--no-tools` blind) | Any `provider/model` from `pi --list-models` |
| `openai-compatible` | Stateless HTTP `POST /chat/completions` (no file or web tools) | `gpt-6.3-astra`, `gpt-6.2-sol`, OpenRouter IDs, local Ollama models |
| `none` | Verifier only: disables Pass 3 | Single-pass review |

## Cross-Vendor Oversight & Multi-Model Panels

Developers switch their primary coding model every other week as new releases land. Running oversight on a **different vendor** than your active coding agent catches shared training blind spots, identical sycophancy habits, and overlapping knowledge cutoffs.

### Why Oversee With the Vendor You Are Not Currently Using

- **Break shared blind spots:** If you are coding with Claude Code this week, put Codex (`gpt-6.3-astra`) or Gemini (`auto`) in the overseer seat. When you switch to Codex next week, flip oversight to Claude (`opus`) or Gemini in one command.
- **Independent web & tool habits:** Different model families search differently, read different files first, and question different assumptions.
- **No vendor lock-in:** Keep your exact same local epistemic memory (`~/.trueground/` or `./.trueground/`), owner intent ledger, and living decisions even as you swap primary coding agents and overseers over time.

### One-Command Swaps When You Switch Models

```bash
# Coding in Claude Code this week -> oversee with OpenAI Codex
trueground config set reviewer.provider codex
trueground config set reviewer.model gpt-6.3-astra

# Switched to Codex CLI next week -> oversee with Anthropic Claude
trueground config set reviewer.provider claude
trueground config set reviewer.model opus

# Switched to Gemini CLI or OpenCode -> oversee with Codex + Claude panel
trueground setup --non-interactive --scope global --host gemini \
  --overseers codex:gpt-6.3-astra,claude:opus --strategy rotate
```

### Multi-Vendor Overseer Panels (`--panel`, `--overseers`, `--strategy`)

Trueground can run multiple overseers from different vendors together in Pass 2:

```bash
# Auto-build an opposite-vendor panel from every CLI installed on this machine
trueground setup --non-interactive --scope global --host claude --panel

# Explicit multi-vendor panel (supports provider, provider:model, or provider:model@effort)
trueground setup --non-interactive --scope global --host claude \
  --overseers codex:gpt-6.3-astra@medium,gemini:auto \
  --strategy all \
  --verifier claude

# One-off multi-vendor review from the CLI
trueground review \
  --goal "Choose inference stack for 100k req/day" \
  --proposal "Rent 4 dedicated H100s" \
  --overseers codex:gpt-6.3-astra,gemini:gemini-4-carbon \
  --strategy all
```

Choose between two panel strategies:
- **`all` (default):** Runs every configured overseer read-only in Pass 2. If vendors disagree (for example, Codex says `clear` while Gemini finds a material `factual_error`), Trueground records `agreement: "split"`, surfaces the strongest verified objection, and automatically escalates all panel reports to the Pass 3 verifier to adjudicate.
- **`rotate`:** Cycles across configured vendors turn by turn (`revision % overseers.length`), giving you cross-vendor diversity over long sessions at single-overseer token cost and latency.

### Dynamic Per-Review Model Selection

By default (`policy.allow_agent_model_override: true`), an agent calling `trueground_review` via MCP can select a specific reviewer, verifier, or multi-vendor panel for that review (`reviewer_provider`, `reviewer_model`, `reviewer_effort`, `overseers`, `overseer_strategy`, `verifier_provider`, `verifier_model`). For example, Claude Code can request `codex` with `gpt-6.3-astra` for an architecture audit or `overseers: ["codex:gpt-6.3-astra", "gemini:auto"]` for a high-stakes decision. Disable overrides anytime:

```bash
trueground config set policy.allow_agent_model_override false
```

## How It Works

Trueground runs outside your working agent's conversation so it never shares the same tunnel vision. In Claude Code, automatic hooks start a review when the agent edits files, runs commands, recommends a plan, or says it is done; other agents call Trueground through MCP (or CLI for Pi):

1. **Read the goal first (Pass 1):** Sees only your literal owner intent and locked project facts before seeing your agent's draft, framing, or persuasion. *(Automatic Claude Code Stop hooks skip Pass 1 by default to save time unless you ask for a review; run `trueground config set hooks.skip_blind_on_stop false` to always include it.)*
2. **Check the files and the web (Pass 2):** Inspects real workspace files in read-only mode, searches the live web (when enabled), and optionally runs a multi-vendor overseer panel (`--panel` or `--overseers`).
3. **Second reader verification (Pass 3):** Audits every material objection, vendor split, and attempt to clear a previously failed check. Weak objections self-retract. Verified defects return a structured block (`REQUIRED FIX`, `ANCHOR`, `VERIFIED EVIDENCE`, `REQUIRED CHECK BEFORE FINISHING`).

If nothing material is wrong, Trueground stays silent. Trueground never blocks the same turn twice in a row.

## Epistemic Memory Across Compactions

State is stored locally (`~/.trueground/` globally or `./.trueground/` per repo) and survives context compaction:

- **Owner Intent Ledger:** Only the human owner can establish, pivot, exempt, or revoke goals. Destructive intent pivots detected from chat transcripts queue as reviewable inbox candidates instead of silently rewriting goals.
- **Verified Axioms & Obsolete Premises:** Observed ground truths backed by non-builder evidence, source-family deduplication, and temporal supersession.
- **Testable Hypotheses:** Pre-registered claims with explicit `confirm_if` and `falsify_if` criteria.
- **Living Decisions (ATMS):** Decisions linked to supporting premises (`all_required` or `any_sufficient`). When a supporting premise turns obsolete or is falsified, only dependent decisions reopen to `reconsider`.
- **Persistent Scoped Checks:** Failed checks stay open across compactions and cannot flip to `passed` without cited evidence on the bound artifact and Pass 3 verifier confirmation.

## Configuration

Settings layer cleanly in order: defaults -> `~/.trueground/config.json` -> `<repo>/.trueground/config.json` -> `TRUEGROUND_*` environment variables -> CLI/MCP flags.

```bash
trueground config show
trueground config set reviewer.provider codex
trueground config set reviewer.model gpt-6.3-astra
trueground config set reviewer.reasoning_effort medium
trueground config set reviewer.web true
trueground config set overseer_strategy rotate
trueground config set verifier.provider claude
trueground config set hooks.block_on_minor false
```

## Local Owner Console

Inspect projects, approve draft decisions, resolve alerts, record owner intent, and run decision watches in your browser (localhost-only, CSRF-protected):

```bash
trueground ui
```

## Opt Out or Uninstall Anytime

- **One folder:** create an empty `.trueground-ignore` file in that directory.
- **One session:** set `TRUEGROUND_OFF=1`.
- **Clean removal:** strips only Trueground's hooks, MCP entries, and `<!-- trueground:start/end -->` prompt blocks while preserving everything else:

```bash
trueground uninstall --scope global
trueground uninstall --scope local
```

## Tests

```bash
npm test
```

## License

MIT. See `LICENSE`.
