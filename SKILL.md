---
name: trueground
description: Use Trueground MCP tools to run independent, unanchored adversarial reviews, pre-register hypotheses, draft living decisions, and verify external claims against code, live web sources, and local evidence snapshots.
---

# Using Trueground

Trueground runs in a separate read-only process outside your conversation thread so it checks your goals, workspace files, and live web sources independently (note: automatic Claude Code Stop hooks skip blind Pass 1 by default unless `hooks.skip_blind_on_stop` is set to `false`).

## When to Call `trueground_review`

Call `trueground_review` **before** delivering or committing:
- Architectural, library, pricing, vendor, or model recommendations.
- Quantitative, scientific, benchmark, or compliance claims.
- Multi-file code changes or declarations that work is "complete" or "all tests pass".

Skip `trueground_review` for trivial edits, typo fixes, formatting, or simple file reads.

## How to Call It Cleanly

1. Keep `goal` strictly to the **owner's actual purpose and constraints**. Never sneak your draft proposal into `goal`, because Pass 1 reads `goal` blind before seeing `proposal`.
2. Put your concrete plan, claim, diff summary, and test output in `proposal`. Pass `workspace` with the active repository root path whenever calling a global MCP server so Trueground derives the right repo-scoped project ID and inspects the right files read-only.
3. Choose `phase` accurately:
   - `exploring`: early brainstorming (non-factual preference flags are deferred; factual errors still surface).
   - `deciding`: choosing an architecture, dependency, or plan.
   - `committing`: about to ship, merge, publish, or claim completion (triggers Pass 3 independent verification).
4. Optional per-review model selection (owner opt-in): by default `policy.allow_agent_model_override` is `false`. When the owner enables it, call `trueground_status` (or `trueground models --json`) to inspect detected and catalog models, then pass `reviewer_provider`, `reviewer_model`, `reviewer_effort`, `overseers`, `overseer_strategy`, `verifier_provider`, or `verifier_model` (working agents cannot disable an enabled Pass 3 verifier). Prefer overseers from a different vendor than your own model.

## Epistemic Tools

- `trueground_status`: read active owner goals, open alerts, failed checks, living decisions needing reconsideration, Token-Savings Meter totals, active model config, and cached hydrated providers.
- `trueground_ontology`: inspect active axioms, obsolete premises, hypotheses, decisions, checks, and saved research notes.
- `trueground_hypothesis`: pre-register risky assumptions with explicit `confirm_if` and `falsify_if` criteria before running experiments.
- `trueground_decide`: draft a living decision with `premise_ids` and `would_reconsider_if`. Only the owner can approve decisions or mutate project intent.
- `trueground_check_watches`: check active living decisions against local snapshots or live web search.
- `trueground_evidence`: query local Format v2 evidence snapshots and (only when explicitly enabled by the owner) hosted Trueground landscape cards, recording conservative estimated token savings.
