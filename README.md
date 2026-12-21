# Trueground

Independent, read-only oversight, epistemic memory, and live ground-truth checks for AI agents.

Zero npm dependencies. Pure ESM. Node.js 22+. MIT license.

## Let Your Agent Set It Up (Fastest)

Point any coding agent (Claude Code, Codex CLI, Gemini CLI, Cursor, Antigravity, OpenCode, Copilot) at this repository and say:

> Read `SETUP.md` in this repo and set up Trueground for me.

Your agent will detect your installed CLIs and models, ask you one short confirmation (global vs. local, hooks vs. prompt + MCP, and your reviewer/verifier model pair), wire everything idempotently, and run a verification check.

## Human Quick Start

```bash
git clone https://github.com/jordan-gibbs/trueground.git
cd trueground
node bin/trueground.mjs setup
```

Or run non-interactively in one command:

```bash
# Example 1: Claude Code globally using Codex Astra as reviewer + Claude as verifier
node bin/trueground.mjs setup --non-interactive \
  --scope global --mode hooks+mcp --host claude \
  --reviewer codex --model gpt-6.3-astra --effort medium \
  --verifier claude

# Example 2: Claude Code using Claude Code alone (no second CLI required)
node bin/trueground.mjs setup --non-interactive \
  --scope global --mode hooks+mcp --host claude \
  --reviewer claude --model opus --effort high \
  --verifier claude --verifier-model sonnet

# Example 3: Codex CLI project-locally using prompt + MCP and Claude as reviewer
node bin/trueground.mjs setup --non-interactive \
  --scope local --mode prompt+mcp --host codex \
  --reviewer claude --model opus \
  --verifier codex --verifier-model gpt-6.3-astra
```

Verify your setup anytime:

```bash
node bin/trueground.mjs doctor --smoke
```

## Any Agent, Any Reviewer Model

Trueground separates the **host agent** doing the work from the **reviewer** and **verifier** checking it.

### Supported Host Agents (`--host`)
- `claude` (Claude Code): supports `hooks+mcp` (`UserPromptSubmit` + `Stop` hooks + MCP), `prompt+mcp` (`CLAUDE.md` + MCP), or `mcp` only; both `global` and `local` scopes.
- `codex` (OpenAI Codex CLI): `prompt+mcp` (`AGENTS.md` + bounded `[mcp_servers.trueground]` TOML block in `config.toml`) or `mcp`; `global` and `local`.
- `gemini` (Gemini CLI): `prompt+mcp` (`GEMINI.md` + `settings.json` MCP) or `mcp`; `global` and `local`.
- `cursor` (Cursor): `prompt+mcp` (`.cursor/rules/trueground.mdc` + `mcp.json`) or `mcp`; `global` and `local`.
- `antigravity`: `prompt+mcp` + `mcp_config.json` / `.mcp.json`; `global` and `local`.
- `opencode`: `prompt+mcp` + `opencode.json` local MCP entry; `global` and `local`.
- `copilot` (GitHub Copilot CLI): `prompt+mcp` (`.github/copilot-instructions.md` + `.copilot/mcp-config.json`) or `mcp`; repo-local.

### Supported Reviewer & Verifier Providers (`--reviewer`, `--verifier`)
- `codex`: OpenAI Codex CLI in `--sandbox read-only` (`--model`, `--effort`, live web search).
- `claude`: Claude Code CLI in isolated read-only mode (`--tools Read,Grep,Glob,WebSearch,WebFetch`, hooks disabled, `--model`, `--effort`).
- `gemini`: Gemini CLI in read-only `--approval-mode plan` (`--model`).
- `opencode`: OpenCode CLI (`--model provider/model`, `--variant`).
- `openai-compatible`: Direct HTTP API via Node 22 `fetch` (OpenAI, OpenRouter, or local compatible endpoint using `--base-url` and `--api-key-env`).
- `none`: Allowed for `--verifier` if you want single-pass review only.

### Dynamic Model Selection
By default (`policy.allow_agent_model_override: true`), an agent calling the `trueground_review` MCP tool can pick a specific reviewer or verifier per call (`reviewer_provider`, `reviewer_model`, `reviewer_effort`, `verifier_provider`, `verifier_model`). For example, Claude Code can invoke Codex Astra for a deep architecture audit or Gemini for a second perspective. Lock overrides off anytime:

```bash
node bin/trueground.mjs config set policy.allow_agent_model_override false
```

## How It Works

Trueground runs outside your working agent's conversation so it never shares the same tunnel vision:

1. **Blind first read (Pass 1):** Sees only your literal owner intent and verified active axioms, before seeing your agent's draft, framing, or persuasion.
2. **Read-only investigation (Pass 2):** Inspects your real workspace files in a read-only sandbox, searches the live web (when enabled), and checks optional local primary-source evidence snapshots.
3. **Independent verification (Pass 3):** A second reader audits every material objection and every attempt to clear a previously failed check. Weak objections are automatically retracted. Verified defects return a structured block (`REQUIRED FIX`, `ANCHOR`, `VERIFIED EVIDENCE`, `REQUIRED CHECK BEFORE FINISHING`).

Routine edits and chatter stay completely silent.

## Epistemic Memory Across Compactions

State is stored locally (`~/.trueground/` globally or `./.trueground/` locally) and survives context compaction:

- **Owner Intent Ledger:** Only the human owner can establish, pivot, exempt, or revoke goals. Destructive intent pivots detected from chat transcripts queue as reviewable inbox candidates instead of silently rewriting goals.
- **Verified Axioms & Obsolete Premises:** Observed ground truths backed by non-builder evidence, source-family deduplication, and temporal supersession.
- **Testable Hypotheses:** Pre-registered claims with explicit `confirm_if` and `falsify_if` criteria.
- **Living Decisions (ATMS):** Decisions linked to supporting premises (`all_required` or `any_sufficient`). When a supporting premise turns obsolete or is falsified, only dependent decisions reopen to `reconsider`.
- **Persistent Scoped Checks:** Failed checks stay open across compactions and cannot flip to `passed` without cited evidence on the bound artifact and Pass 3 verifier confirmation.

## Configuration

Config merges cleanly in order: defaults -> `~/.trueground/config.json` -> `<repo>/.trueground/config.json` -> `TRUEGROUND_*` environment variables -> CLI/MCP flags.

```bash
node bin/trueground.mjs config show
node bin/trueground.mjs config set reviewer.provider codex
node bin/trueground.mjs config set reviewer.model gpt-6.3-astra
node bin/trueground.mjs config set reviewer.reasoning_effort high
node bin/trueground.mjs config set reviewer.web true
node bin/trueground.mjs config set verifier.provider claude
node bin/trueground.mjs config set hooks.block_on_minor false
```

## Local Owner Console

Inspect projects, approve draft decisions, resolve alerts, record owner intent, and run decision watches in your browser (localhost-only, CSRF-protected):

```bash
node bin/trueground.mjs ui
```

## Opt Out or Uninstall Anytime

- **One folder:** create an empty `.trueground-ignore` file in that directory.
- **One session:** set `TRUEGROUND_OFF=1`.
- **Clean removal:** removes only Trueground's hooks, MCP entries, and `<!-- trueground:start/end -->` prompt blocks while preserving everything else:

```bash
node bin/trueground.mjs uninstall --scope global
node bin/trueground.mjs uninstall --scope local
```

## Tests

```bash
npm test
```

## License

MIT. See `LICENSE`.
