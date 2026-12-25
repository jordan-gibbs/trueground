# Trueground Agent Onboarding Playbook

If a user pointed you at Trueground (via this repository or npm) and asked you to set it up, follow these steps cleanly. Keep human interaction to **one short confirmation** and leave the workspace untouched unless local scope is requested.

*(Replace `trueground` below with `node bin/trueground.mjs` if running directly from a cloned repo without a global npm install.)*

## Step 1: Ensure CLI Availability & Detect Environment

If `trueground` is not already installed globally and you are not inside the cloned repo, install it globally so hooks and MCP servers do not depend on temporary `npx` cache folders:

```bash
npm install -g trueground
```

Then run detection and live model hydration:

```bash
trueground detect --json
trueground models --refresh --json
```

Read the JSON output carefully:
- `node`: confirm Node.js >= 22.
- `providers`: which reviewer/verifier CLIs or API keys are ready (`codex`, `claude`, `gemini`, `opencode`, `copilot`, `cursor-agent`, `amp`, `cline`, `pi`, `openai-compatible`).
- `models`: detected models and December 2026 catalog fallbacks on this machine (`live: true` means detected locally; `authenticated: false` on providers like `pi` means login is still needed; actual model access depends on each provider's plan and login).
- `detected_hosts`: which host agent configs exist (`claude`, `codex`, `gemini`, `cursor`, `antigravity`, `opencode`, `copilot`, `amp`, `cline`, `pi`).
- `recommended`: pre-computed best opposite-vendor (or single-provider isolated) setup and exact command (pass `--host <name>` to `trueground detect` to tailor recommendations for a specific host).

## Step 2: Confirm One Compact Choice With the User

Unless the user already specified all preferences in their prompt, send **one brief message** showing the recommended defaults and live-detected models so they can reply "yes" or tweak any item:

1. **Scope:** `global` (all repos via `~/.trueground/`, automatically isolated per repo) or `local` (this repo only via `./.trueground/`; automatically adds `.trueground/` to `.gitignore` in git repos).
2. **Host agent(s):** default to the user's current agent (or any combination of detected hosts: `claude`, `codex`, `gemini`, `cursor`, `antigravity`, `opencode`, `copilot`, `amp`, `cline`, `pi`).
3. **Mode:**
   - `hooks+mcp` (recommended for Claude Code, Codex CLI, Gemini CLI, Cursor, and Antigravity: automatic prompt + stop lifecycle hooks with secret-redacted turn tool-trace plus MCP tools)
   - `prompt+mcp` (recommended for OpenCode, Copilot, Amp, Cline, Pi, or hook-capable hosts if the user prefers manual MCP reviews: wires MCP + a clean removable prompt block; note Cursor, Antigravity, Copilot, and Cline use repo-local instructions rather than global prompt files)
   - `mcp` (MCP tools only, zero hooks, zero prompt edits; note Pi has no built-in MCP server config, so `--mode mcp` makes zero edits on Pi)
4. **Reviewer, Verifier & Pass 0 Triage models:** show the recommended opposite-vendor pair (and multi-vendor `recommended.panel` if 2+ distinct opposite vendors are installed) plus top detected/catalog models from `trueground models --refresh --json` (for example: Pass 0 `auto` small model like `gpt-6-luna` / `haiku` / `gemini-3.1-flash-lite` -> `codex:gpt-6.2-sol` scout -> `claude:sonnet` verifier, or `codex:gpt-6.3-astra` for maximum hard-block recall). Note whether live web search is enabled (default `true`).

## Step 3: Run Non-Interactive Setup

Execute one single-line deterministic command matching the user's choice (works in bash, zsh, and Windows PowerShell):

```bash
trueground setup --non-interactive --scope <global|local> --mode <hooks+mcp|prompt+mcp|mcp> --host "<host1[,host2]>" [--reviewer <provider>] [--model <model>] [--effort <low|medium|high|xhigh|max>] [--panel | --overseers "<provider[:model[@effort]],...>"] [--strategy <all|rotate>] [--verifier <provider|none>] [--verifier-model <model>] [--triage <auto|provider|none>] [--triage-model <model>] [--triage-min-score <0-10>] [--base-url <url>] [--api-key-env <ENV_VAR>] [--verifier-base-url <url>] [--verifier-api-key-env <ENV_VAR>] [--evidence-dir <path>] --json
```

Useful flags:
- `--panel`: automatically select up to one installed opposite-vendor CLI per distinct vendor as a multi-vendor overseer panel (falling back to multi-model wrappers up to two overseers).
- `--overseers "codex:gpt-6.2-sol,gemini:auto"`: explicitly configure multiple overseers from different vendors (repeatable or comma-separated).
- `--strategy <all|rotate>`: `all` runs every overseer sequentially in Pass 2 and escalates vendor splits to Pass 3; `rotate` cycles vendors turn by turn.
- `--triage <auto|provider|none>` / `--triage-model <id>` / `--no-triage`: configure Pass 0 stateless risk triage (defaults to `auto`, picking the fast/small model for your reviewer provider with `min_risk_score: 7` and `forward_on_web_check: true`).
- `--no-web`: disable live web search during reviews (tool-enforced on `codex` and `claude`; prompt-instructed on `gemini`).
- `--no-verifier`: skip Pass 3 verifier (single-pass review only).
- `--allow-agent-model-override`: opt in to letting MCP agents choose reviewer/verifier models per call (off by default for owner control; agents can never disable an enabled Pass 3 verifier).
- `--workspace <dir>`: target a specific repository root when running `local` setup from another directory.

## Step 4: Verify Installation

Run the doctor and deterministic smoke check:

```bash
trueground doctor --json --smoke
```

Confirm `"ok": true` and `"smoke": { "ok": true }`. Note that `doctor --smoke` checks Node version, config, provider CLI/endpoint availability, and a temporary synthetic review with a built-in fake provider; it does not test host config wiring, provider auth tokens, or live model entitlement. If a selected provider shows `"missing"`, tell the user the exact install command or API key env var before finishing.

## Step 5: Report Back Concisely

Tell the user:
- The exact files modified (from the `setup --json` output).
- Active reviewer and verifier models, mode, and scope.
- That they should restart or start a fresh agent session for new hooks/MCP servers to load.
- How to list/refresh models (`trueground models --refresh`), open the Owner Console (`trueground ui`, showing the review timeline and local project memory), pause in any folder (`.trueground-ignore` or `TRUEGROUND_OFF=1`), swap models (`trueground config set reviewer.model ...`), and cleanly uninstall (`trueground uninstall --scope <global|local>`).
