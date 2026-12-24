<p align="center">
  <a href="https://trueground.dev">
    <img src="https://raw.githubusercontent.com/jordan-gibbs/trueground/main/assets/hero.webp" alt="Trueground: Agentic oversight to prevent goal drift, stale information, and cognitive bias" width="100%">
  </a>
</p>

# Trueground: Agentic oversight to prevent goal drift, stale information, and cognitive bias

Trueground sits outside your agent's thread as an independent, read-only reviewer. It verifies claims against your goals, your files, and the live web before bad assumptions compound.

- **50.0%** of audited agent turns had a material defect
- **80.0%** went unraised in the next message and compounded
- **57.8%** blocked by Trueground on blind replay at **89.7%** precision, with **0%** minor nits blocked

<details>
<summary>Baseline audit and full-corpus replay methodology</summary>

December 2026 baseline audit of the founder's own 49 coding and research sessions: 90 equal-weighted substantive turns (30 GPT-6.3 Astra across 7 sessions, 30 Claude Opus 5.5 / Fable 5.2 across 26 sessions, 30 Gemini 4 Neon across 16 sessions), audited by GPT-6.2 Sol using read-only file/shell checks (89 of 90 turns) and live web search (68 of 90), without independent human validation. The 50.0% rate (45/90) has a turn-level 95% Wilson CI of 39.9% to 60.1% (not session-clustered); 80.0% unraised next (32/40) excludes 5 session-ending defects with no follow-up; 64.4% (29/45) were false completions or claims the code contradicted.

In a zero-leakage retrospective replay of all 90 turns (`100%` of the corpus: 45 material defects, 28 clean turns, 17 minor nits; Trueground `v1.2.0`, default Stop-hook mode, opposite-vendor reviewers/verifiers, `0` errors), Trueground blocked **26/45 (57.8%)** material defects (95% Wilson CI `43.3%` to `71.0%`; 23 matched the exact primary defect, 3 caught another verified error in the same reply, plus 11 non-blocking Pass 3 partial flags = `37/45` or `82.2%`), **0/17 (0.0%)** minor-nit turns, and **3/28 (10.7%)** clean turns (**3/45 = 6.7%** across all non-material turns, 95% CI `2.3%` to `17.9%`; **89.7%** block precision; Pass 3 retracted 5 additional non-material false alarms; median latency `77.2s`). Single-developer retrospective evaluation, not a randomized multi-user trial.

</details>

[trueground.dev](https://trueground.dev) · [Why It Exists](#why-trueground-exists) · [In Claude](#where-trueground-works-inside-your-agent) · [Install](#install) · [Cross-Vendor Panels](#cross-vendor-oversight--multi-model-panels) · [How It Works](#how-it-works) · [Agent Setup Playbook](SETUP.md) · MIT license

## Why Trueground Exists

Asking your coding agent to "double-check its work" inside the same conversation rarely catches real failures. Any self-check inside the thread reuses the exact same tunnel vision, skipped files, outdated training weights, and confirmation bias that produced the mistake.

Trueground runs a **separate, read-only model (or multi-vendor panel) outside the thread** to counter three specific failure modes:

- **Goal drift:** Long sessions and context compactions quietly erode your original requirements. Trueground stores your literal goals, approved decisions, and open checks in local files on disk so agents cannot silently redefine "done."
- **Stale information:** Agents answer pricing, release, API, and policy questions from frozen weights even when vendor docs changed last week. Trueground checks live primary sources on the web (or optional Live Landscape) before stale numbers shape your code.
- **Cognitive bias:** Agents celebrate green wrapper scripts without checking what the script omitted. Trueground pairs an independent reviewer (ideally from a different vendor than your active agent) with a second-reader verifier that requires a cited file or URL quote before interrupting, so false completions get stopped while clean turns stay silent.

## Where Trueground Works (Inside Your Agent)

![Sample Claude Code session showing where Trueground's Stop hook intercepts a 10x more expensive model recommendation based on stale weights and vendor bias](https://raw.githubusercontent.com/jordan-gibbs/trueground/main/assets/in-chat.webp)

Trueground wires directly into your agent's lifecycle so you do not have to babysit every turn:

- **Automatic hooks (`Claude Code`, `Codex CLI`, `Gemini CLI`, `Cursor`):** Whenever your agent edits files, runs commands, proposes a plan, or tries to close a turn, Trueground's Stop hook runs an outside read-only review (passing a secret-redacted turn tool-trace). If everything is solid, Trueground stays silent. If a verified defect is found, Trueground blocks the turn with cited evidence so your agent fixes the root cause before you ever build on it.
- **MCP & CLI (`Antigravity`, `OpenCode`, `GitHub Copilot CLI`, `Amp`, `Cline`, `Pi`):** Receives the exact same structured review receipt through MCP tools (`trueground_review`, `trueground_status`, `trueground_ontology`) or the `trueground` CLI.

Below is an **illustrative** block formatted in Trueground's exact hook output structure, showing how Trueground catches stale weights, vendor bias, and goal drift before a 10x cost mistake ships:

```text
[Trueground BLOCK | rev 1 | verified factual_error]

REQUIRED FIX (factual_error): Wired claude-sonnet-5-5 as the default model for the "cheapest high-accuracy" goal based on $2/$10 sticker pricing, but live per-task benchmarks put Claude Sonnet 5.5 at $10.02/task (II 54.7) versus GPT-6.2 Sol at $1.01/task (II 57.3, 10x cheaper and higher accuracy).
ANCHOR: config/models.ts
VERIFIED EVIDENCE:
- [Artificial Analysis, verified live] "GPT-6.2 Sol (OpenAI): peak II 57.3 at $1.01/task | Claude Sonnet 5.5 (Anthropic): peak II 54.7 at $10.02/task"
REQUIRED CHECK BEFORE FINISHING: Compare real per-task cost and accuracy against the budget goal and update config/models.ts before concluding.

Action: Address the REQUIRED items above (or cite direct counter-evidence) before concluding.
```

If nothing material is wrong, Trueground stays silent.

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
# Claude Code globally with Codex Astra reviewer + Claude verifier
trueground setup --non-interactive --scope global --mode hooks+mcp --host claude --reviewer codex --model gpt-6.3-astra --effort medium --verifier claude

# Claude Code alone (no second CLI required)
trueground setup --non-interactive --scope global --mode hooks+mcp --host claude --reviewer claude --model opus --effort high --verifier claude --verifier-model sonnet

# Codex CLI locally with native hooks + Claude Opus 5.6 reviewer + Codex verifier (also adds .trueground/ to .gitignore)
trueground setup --non-interactive --scope local --mode hooks+mcp --host codex --reviewer claude --model claude-opus-5-6 --verifier codex --verifier-model gpt-6.3-astra

# Gemini CLI or Cursor globally with native hooks (BeforeAgent/AfterAgent or beforeSubmitPrompt/stop)
trueground setup --non-interactive --scope global --mode hooks+mcp --host "gemini,cursor" --reviewer codex --model gpt-6.3-astra --verifier claude --verifier-model sonnet

# OpenCode, Copilot, Amp, Cline, or Pi (multiple hosts at once via prompt+mcp)
trueground setup --non-interactive --scope global --mode prompt+mcp --host "opencode,copilot,amp,cline,pi" --reviewer codex --model gpt-6.3-astra --verifier gemini --verifier-model auto

# Multi-vendor overseer panel (Codex + Gemini checking Claude Code; splits escalate to Pass 3)
trueground setup --non-interactive --scope global --mode hooks+mcp --host claude --overseers "codex:gpt-6.3-astra,gemini:auto" --strategy all --verifier claude

# Auto-select opposite-vendor CLIs as a panel (one per distinct vendor)
trueground setup --non-interactive --scope global --host claude --panel

# Direct HTTP API (OpenAI, OpenRouter, or local Ollama/vLLM; verifier inherits --base-url when also openai-compatible)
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
| `antigravity` | `prompt+mcp`, `mcp` | `~/.gemini/antigravity/mcp_config.json` | `.mcp.json`, `AGENTS.md` |
| `opencode` (OpenCode) | `prompt+mcp`, `mcp` | `~/.config/opencode/opencode.json`, `~/.config/opencode/AGENTS.md` | `opencode.json`, `AGENTS.md` |
| `copilot` (GitHub Copilot CLI) | `prompt+mcp`, `mcp` | `~/.copilot/mcp-config.json` | `.copilot/mcp-config.json`, `.github/copilot-instructions.md` |
| `amp` (Sourcegraph Amp) | `prompt+mcp`, `mcp` | `~/.config/amp/settings.json`, `~/.config/amp/AGENTS.md` | `.amp/settings.json`, `AGENTS.md` |
| `cline` (Cline CLI) | `prompt+mcp`, `mcp` | `~/.cline/data/settings/cline_mcp_settings.json` | `.clinerules/trueground.md` (MCP stays global) |
| `pi` (Pi Coding Agent) | `prompt+mcp` (CLI only; `--mode mcp` makes zero edits) | `~/.pi/agent/AGENTS.md` | `AGENTS.md` |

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

Trueground runs outside your working agent's conversation so it never shares the same tunnel vision. In Claude Code, Codex CLI, Gemini CLI, and Cursor, automatic lifecycle hooks (`Stop`, `AfterAgent`, `stop`) start a review when the agent edits files, runs commands, recommends a plan, or says it is done, passing a secret-redacted turn tool-trace (including failing test outputs and literal-credential flags without exposing raw secret values); other agents call Trueground through MCP (or CLI for Pi):

1. **Anchor to your goals (Pass 1, stops goal drift):** Sees only your literal owner intent and locked project facts before seeing your agent's draft, framing, or persuasion. *(Automatic Stop hooks skip Pass 1 by default to save time unless you ask for a full review; run `trueground config set hooks.skip_blind_on_stop false` to always include it.)*
2. **Verify files and the live web (Pass 2, stops stale information):** Inspects real workspace files in read-only mode, searches the live web (when enabled), and optionally runs a multi-vendor overseer panel (`--panel` or `--overseers`).
3. **Cross-check with a second reader (Pass 3, stops cognitive bias):** Audits every material objection, vendor split, and attempt to clear a previously failed check. Weak objections self-retract. Verified defects return a structured block (`REQUIRED FIX`, `ANCHOR`, `VERIFIED EVIDENCE`, `REQUIRED CHECK BEFORE FINISHING`).

If nothing material is wrong, Trueground stays silent. Trueground never blocks the same turn twice in a row.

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
trueground config set reviewer.model gpt-6.3-astra
trueground config set reviewer.reasoning_effort medium
trueground config set reviewer.web true
trueground config set overseer_strategy rotate
trueground config set verifier.provider claude
trueground config set hooks.block_on_minor false
```

## Optional Landscape Lookup & Token-Savings Meter

Trueground oversight always runs locally with your own models and keys (BYOK). By default, `landscape.enabled` is `false` and Trueground makes zero requests to any Trueground server.

If you want faster reviews with fewer frontier web-search loops, you can optionally point Trueground at local verified evidence snapshots (`evidence_dir`) or opt in to the hosted live landscape (`https://api.trueground.dev/v1/hook`):

```bash
# Option A: 100% local Format v2 snapshot directory
trueground config set evidence_dir /path/to/evidence-snapshots

# Option B: Opt-in hosted live landscape (BYOK oversight stays local; fail-open on 402/429/offline)
export TRUEGROUND_API_KEY=tg_live_...
trueground config set landscape.enabled true

# Query matched facts directly or view cumulative savings
trueground evidence --query "Parallel Search Fast pricing"
trueground status
```

When matched facts are available before Pass 2, Trueground injects them as dated ground truth (`landscape_ground_truth`) into Pass 2 and Pass 3 and tracks a transparent **Token-Savings Meter** across `trueground status`, `trueground review`, MCP (`trueground_status` / `trueground_evidence`), and `trueground ui`. Savings are explicitly labeled as conservative estimates (`4,500` tokens and `9s` per avoided frontier web-search loop, `ceil(cards_used / 2)` capped at 4 per lookup). In a live 8-case paired A/B test against `https://api.trueground.dev/v1/hook` (`codex:gpt-6.3-astra` + `claude:sonnet`, 8/8 accuracy on both arms, 769ms avg lookup), hosted landscape pre-grounding cut median latency from `72.5s` to `64.5s` (`-8.0s`), mean web searches from `3.25` to `2.00` (`-38.5%`), and mean input tokens from `120,407` to `103,921` (`-13.7%`, and up to `-86.7%` / `2.4x` faster when cards directly settled the claim). For security, `TRUEGROUND_API_KEY` is only sent to trusted `trueground.dev` hosts; custom `landscape.api_url` endpoints never inherit it unless you explicitly configure `landscape.api_key_env`.

## Local Owner Console

Inspect projects, approve draft decisions, resolve alerts with inline notes, browse the filterable review timeline, track the Token-Savings Meter, record owner intent, and run decision watches in your browser (localhost-only, CSRF-protected, zero external CDN dependencies):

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
