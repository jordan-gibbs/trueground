# Trueground Agent Onboarding Playbook

If a user pointed you at this repository and asked you to set up Trueground, follow these exact steps. Keep human interaction to **one short confirmation** and leave the workspace clean.

## Step 1: Detect the Environment

Run detection from this repo (or wherever Trueground is installed):

```bash
node bin/trueground.mjs detect --json
```

Read the JSON output carefully:
- `node`: confirm Node.js >= 22.
- `providers`: which reviewer/verifier CLIs or API keys are ready (`codex`, `claude`, `gemini`, `opencode`, `openai-compatible`).
- `detected_hosts`: which host agent configs exist (`claude`, `codex`, `gemini`, `cursor`, `antigravity`, `opencode`, `copilot`).
- `recommended`: the pre-computed best cross-model (or single-provider isolated) setup and exact command.

## Step 2: Confirm One Compact Choice With the User

Unless the user already specified all preferences in their prompt, ask **one brief message** showing the recommended defaults so they can reply "yes" or override any item:

1. **Scope:** `global` (applies across all repos via `~/.trueground/`) or `local` (this repo only via `./.trueground/`).
2. **Host agent(s):** default to the user's current agent (or all detected hosts they want wired).
3. **Mode:**
   - `hooks+mcp` (recommended for Claude Code: automatic `UserPromptSubmit` + `Stop` hooks plus MCP tools)
   - `prompt+mcp` (recommended for Codex, Gemini CLI, Cursor, Antigravity, OpenCode, Copilot, or Claude Code without hooks: wires MCP + a clean removable prompt block)
   - `mcp` (MCP tools only, zero hooks, zero prompt edits)
4. **Reviewer & Verifier models:** show the recommended pair from `detect --json` (for example: `codex:gpt-6.3-astra` reviewer + `claude` verifier, or `claude:opus` reviewer + `claude:sonnet` verifier if only Claude is installed). Note whether live web search is enabled (default `true`).

## Step 3: Run Non-Interactive Setup

Execute one deterministic command matching the user's choice:

```bash
node bin/trueground.mjs setup --non-interactive \
  --scope <global|local> \
  --mode <hooks+mcp|prompt+mcp|mcp> \
  --host <host1[,host2]> \
  --reviewer <codex|claude|gemini|opencode|openai-compatible> \
  [--model <model>] \
  [--effort <low|medium|high>] \
  [--verifier <claude|codex|gemini|opencode|openai-compatible|none>] \
  [--verifier-model <model>] \
  [--evidence-dir <path>] \
  --json
```

Useful flags:
- `--no-web`: disable live web search during reviews.
- `--no-verifier`: skip Pass 3 verifier (single-pass review only).
- `--no-agent-model-override`: lock reviewer/verifier models to owner config only.
- `--workspace <dir>`: target a specific repository root when running `local` setup from another directory.

## Step 4: Verify Installation

Run the doctor and deterministic smoke check:

```bash
node bin/trueground.mjs doctor --json --smoke
```

Confirm `"ok": true` and `"smoke": { "ok": true }`. If a selected provider shows `"missing"`, tell the user the exact missing CLI or API key env var before finishing.

## Step 5: Report Back Concisely

Tell the user:
- The exact files modified (from the `setup --json` output).
- Active reviewer and verifier models, mode, and scope.
- That they should restart or start a fresh agent session for new hooks/MCP servers to load.
- How to open the Owner Console (`node bin/trueground.mjs ui`), pause in any folder (`.trueground-ignore` or `TRUEGROUND_OFF=1`), tweak models (`node bin/trueground.mjs config set reviewer.model ...`), and cleanly remove everything (`node bin/trueground.mjs uninstall --scope <global|local>`).
