---
name: adding-a-provider-model
description: Use when adding, removing or repricing a model in `lib/providers/*-pricing.ts`, when `npm run models:check` reports a model missing from the dropdown, when a user says the model list on `/settings` is out of date, or when a provider call returns a 400 about `tool_choice`, `thinking`, `reasoning` or `max_tokens` after a model change.
---

# Adding a provider model

**A model in the dropdown is a promise that all three call shapes work on it and
that its fit scores can be trusted.** The code tells you the three edits (price,
request profile, label) and a guard test fails if you forget the profile. What
the code cannot tell you is whether the profile you wrote is RIGHT — that is
only knowable from a live call, and a wrong one fails at a tenant's key-save or
first search, where the message blames their key.

## The rule

**No model reaches `main` without the three live calls and the golden-set gate
below, run against that exact model id.** `main` auto-deploys; merged is live.

| Thought | Reality |
|---|---|
| "Sonnet 4.6 stays default, so it's opt-in" | The user asked for it because they will select it. Opt-in to a 400 is still a 400. |
| "I copied the sibling model's profile" | Siblings differ: Haiku 5.5 allows forced `tool_choice` and `thinking: disabled`; Sonnet 5.5 rejects both; Opus 5.5 / Fable 5.2 cannot turn thinking off at all. |
| "Unit tests and build pass" | They mock the SDK. They pin the request you SEND, not whether the provider accepts it. |
| "The golden gate is about quality, not correctness" | A model that scores 3 where the golden set says 4 re-sorts the user's table permanently, and the cutoff (`lib/fit-cutoff.ts`) auto-files anything below 3. |
| "No time / no key for a live call" | Then the model does not ship today. Say so; do not merge and note it as a risk. |

## Edits (one model)

Start from `origin/main`, not the local branch — `git fetch && git log --oneline HEAD..origin/main` must be empty.

1. **Price** — `lib/providers/<provider>-pricing.ts`. Key order IS dropdown order: the default first, then newest generation, costliest tiers before cheapest, superseded models last. Rates from the provider's live pricing page via the `web-fetch` agent, never from memory (Anthropic: `platform.claude.com/docs/en/about-claude/pricing`; OpenAI: `platform.openai.com/docs/pricing`). Check for a **long-prompt / long-context tier**; if one exists it goes in `ANTHROPIC_LONG_PROMPT` / `OPENAI_LONG_CONTEXT`, which restates usage so BOTH meters (cents in `lib/metered.ts`, exact ledger in `lib/providers/exact-pricing.ts`) price it. **Search price is per model too** where the provider's tool differs.
2. **Request profile** — `ANTHROPIC_REQUEST_PROFILES` / `OPENAI_REQUEST_PROFILES` in the adapter. Three facts from the model's docs: does it accept a forced tool/function choice; can thinking/reasoning be turned off and with what spelling; which web-search tool type it takes. If thinking cannot be disabled it counts against `max_tokens` — give headroom (8,000 today), because two callers ask for only 500 (`app/actions/parse-role.ts`, `app/actions/resume.ts`).
3. **Label** — `modelLabel` in `lib/providers/catalog.ts`.
4. **Tests** — price row in `<provider>-pricing.test.ts`; a profile assertion in the adapter test. The coverage guard (profiles === priced models) and `model-options.test.ts` (every dropdown model has a label) already bite.
5. `npm run build && npm test`.

Removing or repricing: same files; a removed model may still be STORED on a tenant row — check `tenant_api_keys.model` before deleting its price.

## Live calls (billed to the local key; pennies)

A throwaway `lib/__live-probe.test.ts` calling the adapter directly (`providerFor(id)` from `lib/providers/registry`), results written with `appendFileSync(process.env.PROBE_OUT, …)` — vitest's console output does not survive piping. `$SCRATCH` is the session scratchpad directory, outside the repo. Never print the key; never read `.env.local` (deny-ruled), only load it:

```bash
PROBE_OUT="$SCRATCH/probe.jsonl" node --no-warnings --env-file=.env.local node_modules/.bin/vitest run lib/__live-probe.test.ts
```

Per model, all three must hold:

| Call | Pass |
|---|---|
| `validateKey(key, model)` | `{ ok: true }` |
| `complete({ jsonSchema, maxTokens: 500 })` | parses, and `stopReason` is `tool_use` (Anthropic) — `max_tokens` here means the headroom is wrong |
| `searchAndComplete({ maxSearches: 1 })` | `usage.searches === 1`, non-empty text |

No key for that provider locally → stop and ask the user to add it to `.env.local` themselves. Do not reach for the production key (`railway run` with it is refused, correctly).

## Golden-set gate (per model per round: Haiku ~$0.01, Sonnet ~$0.30, Opus ~$0.60, Fable ~$0.95)

`lib/__fixtures__/fit-golden-set.json` + `gate()` in `lib/fit-agreement.ts`. Runner: `golden-probe.test.ts.template` beside this file.

```bash
cp .claude/skills/adding-a-provider-model/golden-probe.test.ts.template lib/__golden-probe.test.ts
PROBE_OUT="$SCRATCH/golden.jsonl" PROBE_MODELS=<id>[,<id>] PROBE_ROUNDS=3 \
  node --no-warnings --env-file=.env.local node_modules/.bin/vitest run lib/__golden-probe.test.ts
rm lib/__golden-probe.test.ts
```

Other providers: `PROBE_PROVIDER=openai PROBE_KEY_ENV=OPENAI_API_KEY`.

- **Run the control first**: `PROBE_MODELS=claude-sonnet-4-6 PROBE_ROUNDS=1`. It must pass at ≥ 90% exact (measured 97%). If it does not, the harness or the prompt drifted — fix that before judging any new model.
- Three rounds. `gate.pass` must be true in **all three**; `failed` must be empty; `stops` must be only `end_turn`.
- A model that fails is **not offered**, or is offered only with the user's explicit decision after seeing the failing rows — quote that decision and the rows in the PR description. Never edit the golden set, the 0.7 floor, or `ADVERSARIAL_CASES` to make one pass.
- Tell the user the estimated cost before starting; report the `cents` total after.

Measured 2026-12-08 (exact match per round; golden set captured on Sonnet 4.6):

| Model | Exact | Gate | Notes |
|---|---|---|---|
| `claude-haiku-5-5` | 87 / 87 / 87 | pass ×3 | deterministic |
| `claude-sonnet-5-5` | 77 / 77 / 80 | pass ×3 | harsher by one on ~6 roles |
| `claude-opus-5-5` | 70 / 70 / 70 | pass ×3 | exactly AT the 70% floor; deterministic |
| `claude-fable-5-2` | 77 / 73 / 80 | **fail 1 of 3** | Quietco scored 5 (expected 4) in one round; scores vary between rounds. Kept by the owner's decision (2026-12-08), labelled "fit scores vary run to run" |

## Ship

The probe files must be deleted before `npm run build` (the build typechecks `lib/`). PR → merge → `railway deployment list --service web --limit 1 --json` and compare `meta.commitHash` to `origin/main`. Then `npm run models:check` should no longer list the model.

## Staying current is manual

`npm run models:check` is run by hand; nothing runs it on a schedule. Its last line, `NEW_MODELS: provider:id,…` or `NEW_MODELS: none`, names models released after `REVIEWED_THROUGH` in `scripts/check-models.mjs` that are missing from the price tables and not in `NOT_OFFERED`. The report above it also lists older models left out on purpose — ignore those.

- A model that fails the gate, or that the owner declines, goes in `NOT_OFFERED` with the reason.
- A provider reported as `skipped` was NOT checked; `NEW_MODELS: none` says nothing about it. OpenAI is skipped locally until `OPENAI_API_KEY` is in `.env.local`.
- **A weekly cloud scheduled task for this was built and removed on 2026-12-08** at the owner's request — setting up keys in the cloud environment was not worth it. Do not re-propose it unless asked. If it is ever rebuilt: a variable named `ANTHROPIC_API_KEY` is not passed through to a cloud session, which is why the script also reads `JOBS_ANTHROPIC_API_KEY` / `JOBS_OPENAI_API_KEY`; the environment's network access must allow `api.anthropic.com` and `api.openai.com`; and a network secret does not replace the key header the script sends.

## Shipped without the gate (owner's decision, 2026-12-08)

`gpt-6.2-sol`, `gpt-6.2-astra`, `gpt-6.1-terra` and `gpt-6-luna` are in the dropdown with NO live call and NO golden-set run — there was no OpenAI key. Three adapter assumptions are unverified: search content tokens appear in `usage.input_tokens`; a forced function call works with reasoning on; `max_tool_calls` caps the `web_search` tool. The first time an OpenAI key is available, run the live calls and the gate on all four before trusting them, and before touching `lib/providers/openai.ts`.
