# Sage

> Botanical-named code review agent. Runs on pi.dev (default), Claude Code, Codex CLI, or Antigravity CLI via the `--substrate` flag. Speaks Myelin envelopes. Posts via `gh` (GitHub) or `glab` (GitLab).

Sage reviews GitHub pull requests and GitLab merge requests through composable lenses: CodeQuality always runs, and Security, Architecture, ContextDrift, EcosystemCompliance, Performance, Maintainability, and HonestOracle run when their applicability signals match the PR. It publishes verdicts as Myelin envelopes for the cortex dashboard, pilot loop, and any other consumer to render. The forge backend is selected per-review via `--forge`, `SAGE_FORGE` env, or URL shape (sage#43).

**In-process inside cortex** (sage#40). Cortex's `ReviewConsumer` owns the NATS subscribe loop, queue-group, ack/nak, redelivery, signature verification (D1), and lifecycle envelope emission. Sage exposes its review pipeline (`reviewPr` in `src/lenses/workflow.ts`) as the `pipelineRunner` cortex injects into the consumer. One cortex process owns every reviewer agent (sage, fern, future); one PID, one log stream, one restart semantics.

## Design reference

`~/work/mf/cortex/docs/design-pi-dev-review-agent.md` — the architecture this implements.

## Install

### Via arc (recommended)

Once cortex is running and `arc` is on PATH:

```bash
arc install github:the-metafactory/sage
```

This single command:

1. Clones sage to `~/.config/metafactory/pkg/repos/sage/`
2. Drops `persona.md` into `~/.config/cortex/personas/sage.md`
3. Renders `sage.md` into `~/.config/cortex/agents.d/sage.md` (identity + trust + per-flavor `code-review.*` capabilities)
4. Signals cortex to reload — cortex reads `agents.d/sage.md`, wires sage's review pipeline as the in-process `pipelineRunner` for its `ReviewConsumer`, and starts subscribing to `tasks.code-review.*` for the declared flavors
5. Mints sage's NATS credentials (`cortex creds issue sage`) scoped to the declared `runtime.capabilities`

There is no separate launchd plist, no `~/Library/LaunchAgents/ai.meta-factory.sage.plist`, no daemon to start. Cortex is the one process that owns sage's subscription and lifecycle (sage#40).

See `arc-manifest.yaml` for the full spec and `scripts/` for the lifecycle hooks. Architecture context: `cortex/docs/design-arc-agent-bots.md` §3.2.

### Manual (for development)

```bash
cd ~/work/sage
bun install
cp .env.example .env
```

Prerequisites:

- [`bun`](https://bun.sh/) >= 1.1
- For GitHub reviews: [`gh`](https://cli.github.com/) authenticated (`gh auth status` green)
- For GitLab reviews: [`glab`](https://gitlab.com/gitlab-org/cli) authenticated (`glab auth status` green)
- One of the supported substrates on `$PATH`:
  - [`pi`](https://pi.dev/docs/latest/usage) (default) — `npm i -g @earendil-works/pi-coding-agent`
  - [`claude`](https://docs.claude.com/en/docs/agents-and-tools/claude-code/overview) — for `--substrate claude`
  - `codex` CLI — for `--substrate codex`
  - `agy` CLI, signed in — for `--substrate antigravity`
- A running cortex process if you want bus-driven dispatch (cortex hosts sage's in-process consumer). `review` mode does not need NATS or cortex.

## Usage

### Offline review — no bus required

```bash
# GitHub PR — autodetected from URL/shorthand
bun run src/cli/index.ts review the-metafactory/cortex#58
bun run src/cli/index.ts review https://github.com/the-metafactory/cortex/pull/58 --post

# GitLab MR — autodetected from URL/!N shorthand
bun run src/cli/index.ts review the-metafactory/sage!12
bun run src/cli/index.ts review https://gitlab.com/group/project/-/merge_requests/3 --post

# Self-hosted GitLab
bun run src/cli/index.ts review group/proj!7 --forge gitlab --gitlab-host gitlab.example.com
```

Without `--post` Sage renders the review to stdout. With `--post`, Sage submits via `gh pr review` (GitHub) or `glab api .../notes` plus `/approve` or `/unapprove` (GitLab).

### Forge selection

The forge backend is resolved once per invocation. Precedence:

1. `--forge github|gitlab` flag
2. `SAGE_FORGE` environment variable
3. URL detection (`github.com` / `/pull/N` / `OWNER/REPO#N` → github; `/-/merge_requests/N` / `GROUP/PROJ!N` → gitlab)
4. Default `github`

For self-hosted GitLab, set the host via `--gitlab-host` or `SAGE_GITLAB_HOST` env. The `host` is also persisted into the parsed `PrRef` when the URL contains it, so `--gitlab-host` is only needed for shorthand `!N` refs pointing at a non-`gitlab.com` instance.

### Bus listener

Sage no longer runs its own bus listener. Cortex's `ReviewConsumer`
subscribes to the code-review subjects and invokes sage's review pipeline
as an in-process `pipelineRunner` (sage#40). Start cortex; sage's
subscription comes up with it.

### NATS-driven dispatch (with a running cortex hosting sage)

```bash
bun run src/cli/index.ts dispatch the-metafactory/sage#1
```

Publishes a `tasks.code-review.typescript` envelope and streams the
`dispatch.task.*` lifecycle + `code.pr.review.*` verdict back. Exits 0 on
`completed`, 1 on `failed`, 2 on timeout. Pass `--post` to ask the receiver
to post the review to GitHub via `gh`. Pass `--wait 1200` to bump the cap.

The receiving cortex's `ReviewConsumer` subscribes to (per declared sage flavors):

- `local.{principal}.{stack}.tasks.code-review.<flavor>` (Offer Dispatch — competing consumer; flavors from `runtime.capabilities`)
- `local.{principal}.{stack}.tasks.@did-mf-sage.>` (Direct/Delegate Dispatch — named recipient)

And publishes:

- `local.{principal}.{stack}.dispatch.task.{started,progress,completed,failed,post-failed}`
  - `post-failed` (sage#16): lens work succeeded but the `gh pr review` call threw. Verdict is on disk at `~/.config/sage/reviews/<owner>-<repo>-<n>.{json,md}`; the envelope payload carries the original `verdict` plus a structured `error: { message }`. Sibling of `failed` in the lifecycle namespace because it describes what happened to the message, not the message itself.
- `local.{principal}.{stack}.code.pr.review.{approved,changes-requested,commented}`

### Task envelope payload

```json
{
  "id": "<uuid>",
  "source": "metafactory.cortex.dispatch",
  "type": "tasks.code-review.typescript",
  "timestamp": "2026-05-12T12:00:00Z",
  "sovereignty": {
    "classification": "local",
    "data_residency": "CH",
    "max_hop": 0,
    "frontier_ok": true,
    "model_class": "any"
  },
  "payload": {
    "pr_url": "https://github.com/the-metafactory/cortex/pull/58",
    "post": true
  }
}
```

Either `pr_url` or `(owner, repo, number)` is required. `post` defaults to `cfg.postReviews`. `forge` is an optional additive field (sage#43); receivers default to `"github"` when absent for back-compat with pre-#43 envelopes.

## Architecture

```
                                ┌───────────────────────────┐
                                │      NATS (Myelin bus)    │
                                └────────────┬──────────────┘
                                             │
       local.{principal}.{stack}.tasks.code-review.<flavor>      local.{principal}.{stack}.tasks.@did-mf-sage.>
                                             ▼
            ┌───────────────────────────────────────────────────┐
            │   cortex ReviewConsumer (cortex#237)              │
            │   subscribe + ack/nak + lifecycle envelopes       │
            │   D1 signature verification on inbound            │
            │   ─── invokes injected pipelineRunner ───►        │
            └────────────────────────┬──────────────────────────┘
                                     │
                                     ▼
            ┌───────────────────────────────────────────────────┐
            │           sage/src/lenses/workflow.ts             │
            │                  reviewPr(opts)                   │
            │  ┌─────────────────────────────────────────────┐  │
            │  │  gh pr view + gh pr diff  →  PrMetadata     │  │
            │  └──────┬──────────────────────────────────────┘  │
            │         │                                         │
            │         ▼                                         │
            │  ┌─────────────────────────────────────────────┐  │
            │  │  Applicable lenses → selected Substrate JSON │  │
            │  └──────┬──────────────────────────────────────┘  │
            │         │  Architecture/ContextDrift get context docs
            │         ▼                                         │
            │  decideVerdict → gh pr review --comment/approve   │
            └────────────────────────┬──────────────────────────┘
                                     │
                                     ▼
              local.{principal}.{stack}.code.pr.review.{approved|…}
              local.{principal}.{stack}.dispatch.task.completed
```

## Module map

| Path | Purpose |
|------|---------|
| `src/cli/index.ts` | `sage review`, `sage dispatch`, `sage init` |
| `src/bus/connect.ts` | Shared NATS connect helper used by `sage dispatch` |
| `src/bus/dispatcher.ts` | `sage dispatch` — bus-side publisher half (cortex's `ReviewConsumer` is the receiver) |
| `src/bus/emit.ts` | Outbound envelope emitter |
| `src/lenses/workflow.ts` | `reviewPr` — the entry point cortex invokes as the in-process `pipelineRunner` |
| `src/substrate/types.ts` | `Substrate` interface — substrate-neutral surface every coding harness implements |
| `src/substrate/spawn.ts` | Shared subprocess helpers for substrate wrappers |
| `src/substrate/json.ts` | `runJsonViaTextExtraction` — forgiving JSON extractor reused by substrates without native structured output |
| `src/substrate/env.ts` | `buildSubstrateEnv()` — allow-listed env forwarding with PI_*/CLAUDE_*/ANTHROPIC_*/CODEX_*/ANTIGRAVITY_*/AGY_* namespaces |
| `src/substrate/pi.ts` | `PiSubstrate` — wraps `pi -p` |
| `src/substrate/claude.ts` | `ClaudeSubstrate` — wraps `claude -p` with native `--output-format json` |
| `src/substrate/codex.ts` | `CodexSubstrate` — wraps `codex exec` |
| `src/substrate/antigravity.ts` | `AntigravitySubstrate` — wraps headless `agy` |
| `src/substrate/select.ts` | `selectSubstrate()` — flag > env > config > pi resolution |
| `src/forge/types.ts` | `ForgeBackend` interface — platform-neutral PR/MR ops |
| `src/forge/parse.ts` | Top-level PR/MR ref parser (routes github/gitlab) |
| `src/forge/select.ts` | `selectForge({flag, env, fromRef, gitlabHost?})` — backend resolver |
| `src/forge/github/backend.ts` | `gh pr view/diff/review` wrapper, GitHub backend |
| `src/forge/gitlab/backend.ts` | `glab api` wrapper, GitLab backend (incl. approve/unapprove) |
| `src/lenses/types.ts` | `Finding`, `LensReport`, `decideVerdict()` |
| `src/lenses/base.ts` | Shared lens scaffolding (`runLens`, prompt template) |
| `src/lenses/scheduler.ts` | Applicability filtering, bounded parallel lens execution, progress callbacks |
| `src/lenses/registry.ts` | Lens registry and per-lens architecture-doc opt-in metadata |
| `src/lenses/applicability.ts` | Trigger heuristics for conditional lenses |
| `src/lenses/architecture-docs.ts` | Loads target-repo `CONTEXT.md`, `docs/architecture.md`, and `compass/ecosystem/CONTEXT-MAP.md` from the PR base branch |
| `src/lenses/code-quality.ts` | CodeQuality lens (always fires) |
| `src/lenses/security.ts` | Security lens — fires on auth/input/secret/crypto signals |
| `src/lenses/architecture.ts` | Architecture lens — fires on new modules / schema / dep changes |
| `src/lenses/context-drift.ts` | ContextDrift lens — fires on `CONTEXT.md`, docs, or export syntax changes and requires resolvable context-doc citations when docs are loaded |
| `src/lenses/ecosystem-compliance.ts` | EcosystemCompliance lens — fires on cortex.yaml / arc-manifest / hooks / SKILL.md |
| `src/lenses/performance.ts` | Performance lens — fires on hot-path / sync-IO / N+1 signals |
| `src/lenses/maintainability.ts` | Maintainability lens — fires on substantial source changes |
| `src/lenses/honest-oracle.ts` | HonestOracle lens — checks whether PR claims are supported by the diff |
| `src/cli/dispatch.ts` | `sage dispatch` — bus-driven review trigger |
| `src/lenses/workflow.ts` | Per-PR orchestration: fetch → lenses → verdict → optional post |
| `persona.md` | Sage's reviewing voice and principles (root copy shipped by arc) |
| `ISA.md` | Ideal State Articulation (E3 tier) |

## Substrate selection

Sage runs the lens prompts through one of four coding-harness subprocesses.
Selection is process-level — resolved once when the host (cortex, in-process,
or the `sage review` CLI standalone) starts up, and applied to every task
this process handles:

1. CLI `--substrate {pi|claude|codex|antigravity}` flag (on `sage review`)
2. Env `SAGE_SUBSTRATE`
3. Config file `~/.config/sage/config.json` → `substrate.default`
4. Built-in default: `pi` (preserves pre-#14 behavior)

Per-task substrate selection is deliberately not supported (see issue #14
"Out of scope") — same persona on different substrates should produce
envelopes that differ ONLY in `extensions.substrate`, which makes A/B
comparison trivial without diluting verdict reproducibility.

| Substrate | Binary | Native JSON | Notes |
|-----------|--------|-------------|-------|
| `pi` (default) | `pi -p` | text-extraction | Honors `--provider`, `--model`, `--api-key`, `--tools`, `--thinking` |
| `claude` | `claude -p` | `--output-format json` | Reads `CLAUDE_MODEL`, `CLAUDE_PERMISSION_MODE` (default `acceptEdits` for daemons) |
| `codex` | `codex exec` | text-extraction | Reads `CODEX_MODEL`, `CODEX_PROFILE`, `CODEX_SANDBOX`; defaults to read-only sandbox + no approvals |
| `antigravity` | `agy` | text-extraction | Reads `ANTIGRAVITY_BIN`, `ANTIGRAVITY_MODEL`; denies commands, file, web and MCP tools, but `agy` still loads your own settings, plugins and hooks. `agy` cuts a message after about 190 KB, so a larger diff is sent in parts; input over 600 KB fails the lens |

## Provider keys

Sage does **not** call any LLM directly — the substrate does. Provider API
keys live in the parent process env (`.env` for `bun run`, the host cortex
process env for in-process invocation) and Sage forwards them to the
subprocess through an explicit allow-list in `src/substrate/env.ts`.

Auto-forwarded by default:

- `OPENROUTER_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`,
  `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY`,
  `GROQ_API_KEY`, `MISTRAL_API_KEY`, `TOGETHER_API_KEY`,
  `DEEPSEEK_API_KEY`, `XAI_API_KEY`, `PERPLEXITY_API_KEY`,
  `FIREWORKS_API_KEY`, `CEREBRAS_API_KEY`
- Azure: `AZURE_OPENAI_API_KEY`, `AZURE_API_KEY`, `AZURE_API_BASE`, `AZURE_API_VERSION`
- AWS (Bedrock): `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`,
  `AWS_SESSION_TOKEN`, `AWS_REGION`
- Substrate-scoped namespaces: `PI_*` (forwarded only when substrate=pi);
  `CLAUDE_*` and `ANTHROPIC_*` (forwarded only when substrate=claude);
  `CODEX_*` (forwarded only when substrate=codex);
  `ANTIGRAVITY_*` and `AGY_*` (forwarded only when substrate=antigravity)
- Shell essentials: `PATH`, `HOME`, `USER`, `SHELL`, `LANG`, `TZ`, …

Adjust without code changes:

```bash
# Forward extra keys
SAGE_ENV_ALLOW=MY_CUSTOM_TOKEN,REGISTRY_TOKEN sage review …

# Block a default forward
SAGE_ENV_DENY=OPENAI_API_KEY sage review …
```

Legacy `PI_ENV_ALLOW` / `PI_ENV_DENY` are still honored for back-compat —
operators don't need to migrate. Non-allow-listed env vars are **not**
forwarded; keeps the substrate subprocess's secret blast radius tight even
when the host cortex process inherits a noisy parent env.

## Roadmap

- **Phase 1:** standalone bus listener + GitHub posting. ✅ shipped.
- **Phase 2 (sage#40):** in-process under cortex's `ReviewConsumer`; per-flavor `code-review.<flavor>` capabilities; signature verification via D1 inherited from cortex. ✅ this PR.
- **Phase 3:** Offer/Direct/Delegate Dispatch modes and OTLP spans.

## License

MIT.

### Incomplete reviews and repository glossary exemptions

Claude reviews check executable availability with `claude --version` before
fetching the PR or starting lenses. Default discovery checks `PATH`, then
`$HOME/.local/bin/claude`, and prints the resolved executable. Explicit
`CLAUDE_BIN` or configured binary paths never fall back to another location.
Set `CLAUDE_BIN` to use a different installation.

For a sandboxed review, choose a writable directory for the completed verdict:

```sh
sage review OWNER/REPO#N --substrate claude --post --output-dir ./review-output
```

`SAGE_REVIEWS_DIR` supplies the same setting. The default remains
`~/.config/sage/reviews`. An explicitly configured directory must pass a write
check before authentication or model work. The default remains best-effort:
if access fails, the CLI warns and continues. JSON and Markdown are saved
before posting when storage is available. Later write failures remain possible.

GitHub validation errors retain both stderr and the JSON response on stdout.
Rate-limit responses stop automatic forge-request retries. After the cooldown, you
can post the saved Markdown without running the models again:

```sh
gh pr review N --repo OWNER/REPO --comment --body-file ./review-output/OWNER-REPO-N.md
```

The saved Markdown includes the findings. Recovery posts a comment without
inline anchors, approval or a changes-requested event.
Check the saved review's commit marker against the PR head before posting it.

If any selected lens fails (including malformed model output), Sage returns
`incomplete`, posts only a comment naming failed lenses, and exits **2**.
Exit **1** means completed review with changes requested; exit **0** means
approved/commented. Retry incomplete attempts; they do not advance Sage's
prior-review baseline. Structured verdict blocks also carry `incomplete`;
consumers must treat it as a retry, never approval.
Claude preflight failures and invalid or unwritable explicit output directories
also exit **2**, before any verdict is produced.

A failed GitHub preflight (`gh api / -i`) exits **2** before any verdict too, and
its last stderr line tells a caller what failed without parsing prose:

```text
SAGE_PREFLIGHT_FAILURE {"kind":"rate-limit","http_status":403,"reset_at":"2026-11-08T21:00:00.000Z"}
```

| `kind` | Meaning | Caller |
|---|---|---|
| `auth` | HTTP 401, or `gh` found no credentials | Needs a person: `gh auth login` |
| `rate-limit` | HTTP 429, or 403 with `retry-after`, `x-ratelimit-remaining: 0` or a rate-limit message | Wait, then retry |
| `transient` | HTTP 5xx, a network error or a `gh` timeout | Retry with backoff |
| `unknown` | Anything else, such as a 403 with no rate-limit evidence, or a missing `gh` | Needs a person |

`http_status` is absent when no response arrived. `reset_at` is present only when
the failed response says when the limit ends; otherwise choose your own wait. The
GitLab preflight does not emit this line.

Commit `.sage.yaml` on the target repository's base branch to exempt intentional
aliases from both the deterministic glossary check and model glossary context:

```yaml
glossary:
  ignore: [Command, pad, crash, spawn]
```

Matching is exact and case-insensitive. Invalid configuration fails the review
rather than silently suppressing findings. Inline `glossary-ignore` markers
remain available for local exemptions.

The same file keeps generated data and evidence folders out of review, so they
cannot overflow a lens's prompt:

```yaml
review:
  exclude:
    - "src/generated-data.ts"
    - "spikes/**/*evidence*/**"
```

Patterns are `Bun.Glob` globs matched against repository-relative paths. Matching
files leave the diff and file list that every lens reads, and the rendered verdict
lists each one. Only the base branch's file counts, so a PR cannot exempt
itself, and an invalid value fails the review. A rename is excluded only when both
paths match. Git quotes a non-ASCII path in the diff header, and such a file stays
reviewed even when it matches. Excluded files get no review at all, and a PR that
touches nothing else can be approved with no code read, so list only content that
needs none.

The deterministic glossary scan checks added lines in three places: Markdown
prose, standalone source comment lines, and the exported names that JavaScript
and TypeScript files declare. An exported name is the name after `export`, or a
public member of an exported class, interface, type literal or enum whose
opening line is in the same hunk. An alias matches a name as a whole word, so
`owner` matches `setOwner` and `run` does not match `runner`. An alias inside a
canonical term is not a hit: where `Score` is a term, `score` is not flagged,
and `tier` is not flagged in "hull tier" where `Hull tier` is a term. The scan
skips executable statements, local names, configuration keys and generated
data. Model lenses still read the source and glossary context; they assess
terminology where a word match cannot establish its meaning. Markdown code
spans and fenced examples remain excluded from prose matching.
