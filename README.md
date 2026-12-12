# Z.ai Code Review

AI-powered GitHub Pull Request code review using Z.ai models. Automatic PR comments, bug detection, improvement suggestions, and security checks via GitHub Actions.

> [!IMPORTANT]
> LLM disclosure: This codebase was written with substantial help from large language models: AI coding agents working from the [`AGENTS.md`](AGENTS.md) brief in this repo.

**Latest version: v0.0.13**

## ✨ What's New in v0.0.13

- 🔄 **Review scope modes** - Choose full, incremental, or hybrid reviews, with safe full-review bootstrap and fallback behavior
- 🎯 **Hybrid follow-ups** - Review the latest implementation delta plus a bounded rotating sample of older PR changes
- 🏷️ **Per-PR overrides** - Implementers can select a mode with `zai-review:*` labels before the next review-triggering push
- 💾 **Completed-review state** - The delta baseline advances only after all selected review chunks succeed

<details>
<summary>Previous: v0.0.12</summary>

- 🛡️ **Safe stream completion** - The terminal `[DONE]` event now has the same normalized shape as token events, preventing a completion-time crash

</details>

<details>
<summary>Previous: v0.0.11</summary>

- 🧠 **High-reasoning output headroom** - The default output budget increased to 32K tokens after production runs exhausted 16K before producing a visible review
- 📦 **Recursive adaptive recovery** - Requests that hit the output limit or inactivity timeout are split repeatedly into smaller sections instead of repeating the same doomed request
- 🔎 **Explicit limit diagnostics** - Logs now distinguish output-budget exhaustion from genuinely empty responses

</details>

<details>
<summary>Previous: v0.0.10</summary>

- 🌊 **Streaming reviews** - Reasoning and answer tokens keep long GLM requests active instead of waiting for one large response
- 🧠 **Explicit reasoning controls** - Supported models default to high reasoning effort with a bounded output budget
- ⏱️ **Longer inactivity timeout** - Requests allow 15 minutes without response bytes, configurable up to one hour
- 📦 **Smaller lossless chunks** - Requests default to 25K patch characters; oversized file patches are split without omission
- 🔁 **Adaptive recovery** - Timed-out chunks are retried as smaller sections with longer, jittered backoff

</details>

<details>
<summary>Previous: v0.0.9</summary>

- 🧵 **Inline threading fixed** - The production entry point no longer breaks thread matching through a circular dependency
- 📦 **Bounded large-PR reviews** - Exclusion patterns and diff budgets prevent oversized API requests and disclose omitted coverage
- 🔁 **Safer API retries** - Permanent client errors fail immediately while transient failures honor bounded `Retry-After` delays
- 🔒 **Dependency security update** - Runtime dependencies were updated to remove known production vulnerabilities

</details>

<details>
<summary>Previous: v0.0.8</summary>

- ⚠️ **Incomplete reviews disclosed** - Final comments show a caution when one or more chunks fail
- 📊 **Clear chunk merge logging** - Logs distinguish successful and failed chunks
- 🧪 **Partial-failure regression coverage** - Tests cover incomplete merged reviews
- 🔎 **Richer retry diagnostics** - Logs include chunk context, prompt size, and elapsed time

</details>

<details>
<summary>Previous: v0.0.7</summary>

- 🧩 **Fixed real-world combined chunk parsing** - Final review grouping now handles plain severity banners, contextual heading-style findings, and bold finding titles from multi-chunk output
- 🧹 **Stops narrative leakage between findings** - Chunk markers and review filler text no longer bleed into the previous finding body
- 🛡️ **Hardened review prompt contract** - The reviewer is now explicitly told to avoid conversational intros, standalone severity banners, and chunk/part headings in chunk responses
- ✅ **Added production-shape regression coverage** - Tests now cover the noisy combined syntax seen in v0.0.6 outputs, not just idealized bracketed findings

</details>

<details>
<summary>Previous: v0.0.6</summary>

- 📍 **Accurate security line numbers** - SecurityCheck now parses diff hunk headers (`@@`) for correct file line numbers
- 📦 **Oversized file handling** - Files exceeding 50KB are flagged and isolated into their own chunk with warnings
- 📄 **Pagination for resolved comments** - Now handles PRs with 100+ resolved review comments
- 🔒 **Input validation** - Thread similarity threshold validated to 0-1 range; head SHA checked early
- 🛡️ **Failure recovery** - All chunks failing now aborts gracefully instead of posting empty review

</details>

<details>
<summary>Previous: v0.0.5</summary>

- 📊 **Fixed multi-chunk severity grouping** - Chunked reviews now stay in Critical, Major, Minor, and Info instead of collapsing into Info after the first chunk
- 💬 **Fixed inline comment threading** - Separate findings no longer pile into the first matching inline thread
- 🧵 **Safer thread reuse** - Replies are now reserved for actual follow-up on the same finding within an existing thread

</details>

## 🎯 Features

- 🐛 **Bug detection** - Identifies logic errors, bugs, and potential runtime issues
- ✨ **Improvement suggestions** - Actionable recommendations for code quality
- 🤖 **AI-driven review** - Leverages Z.ai models for contextual code review
- ⚡ **GitHub Actions native** - Runs automatically on PR events
- 💬 **Inline code suggestions** - Posts actionable diff suggestions as GitHub review comments
- 🔒 **Static security checks** - Scans for hardcoded secrets, eval, dangerous functions, disabled lint
- 📄 **Repository preferences** - Can consume an existing `.zai-feedback.json` preference file when the repository is checked out

<details>
<summary>📦 Advanced Features</summary>

- 📦 **Large PR support** - Automatic chunking for PRs that exceed token limits
- 🚫 **Comment deduplication** - Prevents duplicate suggestions across chunks and reviews
- 🧵 **Threaded comments** - Replies to existing threads instead of creating duplicates
- ⏭️ **Resolved comment filtering** - Skips suggestions on already-resolved discussions
- 📊 **Severity grouping** - Groups findings by severity (Critical, Major, Minor, Info) in collapsible sections
- 🔍 **Outside-diff handling** - Separates and groups comments outside the diff range

</details>

## 📋 Prerequisites

- ✅ A **Z.ai account** with API access - [Get your API key](https://platform.z.ai)
- ✅ A **GitHub repository** with GitHub Actions enabled

## 🚀 Quickstart

### Step 1: Create the workflow file

Create `.github/workflows/code-review.yml`:

```yaml
name: AI Code Review with Z.ai

on:
  pull_request:
    types: [opened, synchronize]

permissions:
  issues: write
  pull-requests: write

jobs:
  review:
    name: Review
    runs-on: ubuntu-latest
    steps:
      - name: Code Review
        uses: L-K-M/zai-code-review@v0.0.13
        with:
          ZAI_API_KEY: ${{ secrets.ZAI_API_KEY }}
          ZAI_MODEL: ${{ vars.ZAI_MODEL || 'glm-5.3' }}
          ZAI_MODEL_FAST: ${{ vars.ZAI_MODEL_FAST || '' }}
          ZAI_MODEL_ESCALATION: ${{ vars.ZAI_MODEL_ESCALATION || 'true' }}
          ZAI_REASONING_EFFORT: ${{ vars.ZAI_REASONING_EFFORT || 'high' }}
          ZAI_MAX_OUTPUT_TOKENS: ${{ vars.ZAI_MAX_OUTPUT_TOKENS || '32768' }}
          ZAI_REQUEST_TIMEOUT_SECONDS: ${{ vars.ZAI_REQUEST_TIMEOUT_SECONDS || '900' }}
          ZAI_REVIEWER_NAME: ${{ vars.ZAI_REVIEWER_NAME || 'Z.ai Code Review' }}
          ZAI_SYSTEM_PROMPT: ${{ vars.ZAI_SYSTEM_PROMPT || '' }}
          EXCLUDE_PATTERNS: ${{ vars.EXCLUDE_PATTERNS || '*.lock,package-lock.json,yarn.lock,pnpm-lock.yaml' }}
          MAX_DIFF_CHARS: ${{ vars.MAX_DIFF_CHARS || '0' }}
          MAX_CHUNK_CHARS: ${{ vars.MAX_CHUNK_CHARS || '25000' }}
          ZAI_REVIEW_MODE: ${{ vars.ZAI_REVIEW_MODE || 'full' }}
          ZAI_UNCHANGED_AUDIT_CHARS: ${{ vars.ZAI_UNCHANGED_AUDIT_CHARS || '25000' }}
          ZAI_THREAD_SIMILARITY_THRESHOLD: ${{ vars.ZAI_THREAD_SIMILARITY_THRESHOLD || '0.6' }}
```

### Step 2: Add your Z.ai API key

1. Go to your repository → **Settings** → **Secrets and variables → Actions**
2. Click **New repository secret**
3. Add: **Name:** `ZAI_API_KEY`, **Value:** Your key from [platform.z.ai](https://platform.z.ai)

### Step 3: Push and test!

Commit the workflow and create a PR. The review appears automatically as a comment.

## 📖 What You'll See

### Review Comment Format

Findings are grouped by severity in collapsible sections:

```
## Z.ai Code Review

**Actionable suggestions identified: 3**

<details>
<summary>🔴 Critical/BLOCKER findings (1)</summary><blockquote>

**SQL Injection in query builder**

**Problem:** User input is directly concatenated into SQL query.

**Impact:** Allows attackers to execute arbitrary SQL commands.

**Suggested fix:**
- const query = `SELECT * FROM users WHERE id = ${userId}`;
+ const query = 'SELECT * FROM users WHERE id = ?';
+ db.query(query, [userId]);

</blockquote></details>

<details>
<summary>🟠 Major comments (2)</summary><blockquote>
...
</blockquote></details>
```

### Inline Suggestions

Actionable code replacements are posted as GitHub review comments:

```diff
- console.log(user);
+ console.log({ user });
```

Reviewers can accept/reject suggestions directly in the GitHub UI.

## 🔒 Security Checks

Built-in static security checks on all diffs:

| Pattern | Severity | Description |
|---|---|---|
| Hardcoded API keys/secrets | Critical | Detects `api_key = "..."` or `secret = "..."` patterns |
| `eval()` usage | Critical | Flags dangerous dynamic code execution |
| Hardcoded passwords | Critical | Detects weak or hardcoded passwords |
| Dangerous functions | Major | Detects exec(), new Function(), child_process require |
| Disabled lint/security | Minor | Flags eslint-disable, tslint:disable |

Security findings now report **accurate file line numbers** using diff hunk headers.

## 🧠 Repository Preferences

If the workflow checks out the repository, the action can consume an existing
`.zai-feedback.json` file to filter known unwanted suggestions. The action does not infer
acceptance from GitHub review events or commit this file automatically.

## 🔄 Review Scope Modes

The default `full` mode reviews the complete PR on every run. Large PRs can opt
into faster follow-up cycles:

- **`full`** — Review the complete PR. Use for initial/deep reviews, high-risk
  changes, or an intentional pre-merge audit.
- **`incremental`** — After the first completed review, review only changes
  since the last successfully reviewed head.
- **`hybrid`** — Review that incremental delta plus a rotating sample of older
  PR changes. This is the recommended mode for iterative review/fix cycles.

The first `incremental` or `hybrid` run is always a full bootstrap review. The
action also falls back to full after force pushes, failed comparisons, or when
no completed review state is available. State advances only when every selected
chunk succeeds.

Set `ZAI_REVIEW_MODE` in the workflow. Implementers can override it per PR by
applying exactly one label before the next review-triggering push:
`zai-review:full`, `zai-review:hybrid`, or `zai-review:incremental`. Conflicting
labels choose the widest/safest scope. In hybrid mode,
`ZAI_UNCHANGED_AUDIT_CHARS` controls the rotating audit budget; set it to `0` to
disable unchanged sampling.

### Two-tier model routing

Set `ZAI_MODEL_FAST` to a cheaper model to route each review chunk by risk.
`ZAI_MODEL` stays the deep tier; every chunk whose paths look sensitive — CI and
automation config, manifests and build files, auth/crypto/session paths, shell
scripts, key material — runs on the deep model, and the rest run on the fast
tier. The review comment reports how many chunks ran on each tier.

Two safety nets sit on top:

- **Escalation** (on by default; `ZAI_MODEL_ESCALATION: 'false'` disables): a
  fast-reviewed chunk is re-reviewed by the deep model when the static security
  patterns trip on its diff or the fast review itself flags a security issue,
  so risky code is seen by both models.
- **Rate-limit fallback**: a chunk routed to the deep model that exhausts its
  retries with HTTP 429 retries once on the fast tier instead of failing.

### Primary endpoint and GoodPrompt aliases

`ZAI_API_URL` can point the primary review requests at an HTTPS
OpenAI-compatible Chat Completions endpoint. When it is empty, the action uses
Z.ai as before. URLs containing username/password userinfo or a fragment are
rejected. Do not place API keys or other secrets in the URL, including its
query string; use `ZAI_API_KEY` instead.

To keep model routing in GoodPrompt, create two enabled virtual models there,
for example `review-initial` and `review-deep`, and give the reviewer a
GoodPrompt API key. Configure each repository once:

Use an action commit that includes the `ZAI_API_URL` input when pinning `uses`.

```yaml
          ZAI_API_KEY: ${{ secrets.GOODPROMPT_API_KEY }}
          ZAI_API_URL: https://prompt.goodvantage.cloud/v1/chat/completions
          ZAI_MODEL: review-deep
          ZAI_MODEL_FAST: review-initial
```

Both tiers then use their GoodPrompt aliases. Change the aliases' routes in
GoodPrompt to change providers without editing the workflow. The action only
sends `reasoning_effort` for recognized upstream model names, so virtual
aliases use each selected provider's default reasoning setting. Keep the
GoodPrompt API key in a repository secret.

If the fast alias cannot complete streamed responses, set
`ZAI_STREAM_FAST: 'false'`. Fast-tier requests then use JSON completions;
deep-tier requests continue streaming. For non-streaming requests, the
inactivity timeout covers the entire wait for the JSON response, so set
`ZAI_REQUEST_TIMEOUT_SECONDS` above the gateway's request deadline.

### Fallback provider

Set `FALLBACK_API_KEY`, `FALLBACK_API_URL` and `FALLBACK_MODEL` to an
OpenAI-compatible streaming chat completions provider, such as Xiaomi MiMo:

```yaml
          FALLBACK_API_KEY: ${{ secrets.MIMO_API_KEY }}
          FALLBACK_API_URL: https://token-plan-sgp.xiaomimimo.com/v1/chat/completions
          FALLBACK_MODEL: mimo-v2.6-pro
```

A chunk that still fails on Z.ai after its retries (and after the rate-limit
fallback above) is reviewed by the fallback model with the same prompt and
output limits. Once the fallback has covered a Z.ai rate limit, later chunks in
that run try the fallback first and keep Z.ai as their backstop. The review
comment counts the chunks the fallback reviewed. Without a key the action
behaves as before; a key without an https URL or a model disables the fallback
with a warning. The fallback provider receives the same diff and prompt as
Z.ai, so enable it only where sending the code to that provider is acceptable.

### Fast-tier provider

Set `FAST_API_KEY`, `FAST_API_URL` and `FAST_MODEL` to give the fast tier its
own OpenAI-compatible provider, such as StepFun:

```yaml
          FAST_API_KEY: ${{ secrets.STEPFUN_API_KEY }}
          FAST_API_URL: https://api.stepfun.ai/step_plan/v1/chat/completions
          FAST_MODEL: step-5
```

With all three set, fast-routed chunks go to that provider and model instead of
`ZAI_MODEL_FAST` on Z.ai, and a rate-limited deep chunk degrades to it rather
than to a model on the rate-limited plan. The Z.ai fast model becomes the
same-tier backstop before the outage fallback, so a fast-provider failure
still produces a review. Without a key the action behaves exactly as before;
a key without an https URL or a model disables the provider with a warning.
The provider receives the same diff and prompt as Z.ai, so enable it only
where sending the code to that provider is acceptable.

Implementers can force a whole-PR tier with `zai-model:deep` or
`zai-model:flash` labels; conflicting labels resolve to the deep tier. A
`zai-model:flash` label skips the escalation pass, and a label-forced deep
chunk fails rather than degrading when rate-limited.

## 🏗️ How It Works

<details>
<summary>Architecture & Processing Pipeline</summary>

For small PRs, all changes are sent in a single streaming API request. Larger PRs are split into lossless 25K-character sections by default. If a request still times out, the action retries it as smaller sections.

**Processing Pipeline:**

1. **Fetch Changed Files** - Retrieves all files in the PR with pagination
2. **Security Check** - Runs static analysis for hardcoded secrets, eval, dangerous functions
3. **AI Review** - Sends diff to Z.ai API with conversational feedback prompt
4. **Post-Processing** - Parses findings, groups by severity, formats with collapsible sections
5. **Inline Suggestions** - Extracts and posts actionable code suggestions as GitHub review comments
6. **Threading** - Checks existing threads and replies instead of creating duplicates
7. **Repository Preferences** - Applies an existing `.zai-feedback.json` file when available
8. **Deduplication** - Filters resolved suggestions and prevents duplicate comments

</details>

## ⚙️ Configuration

<details>
<summary>🔧 Customization Options</summary>

#### Using Repository Variables (Recommended)

1. Go to repository **Settings** → **Secrets and variables → Actions**
2. Click **Variables** → **New repository variable**
3. Add any of:

| Variable | Example | Description |
|----------|---------|-------------|
| `ZAI_API_URL` | `https://prompt.goodvantage.cloud/v1/chat/completions` | Optional HTTPS Chat Completions endpoint for primary reviews; empty uses Z.ai. Keep the matching API key in a secret. |
| `ZAI_MODEL` | `glm-5.3` | AI model to use (the deep tier when `ZAI_MODEL_FAST` is set) |
| `ZAI_MODEL_FAST` | `glm-4.5-flash` | Optional cheaper model for low-risk chunks; enables two-tier routing when different from `ZAI_MODEL` |
| `ZAI_STREAM_FAST` | `true` | Set `false` to request non-streaming JSON completions for fast-tier chunks only |
| `ZAI_MODEL_ESCALATION` | `true` | Re-review fast-tier chunks with the deep model when they trip security signals |
| `FALLBACK_API_URL` | `https://token-plan-sgp.xiaomimimo.com/v1/chat/completions` | OpenAI-compatible fallback provider for chunks Z.ai fails on; pass `FALLBACK_API_KEY` from a secret |
| `FALLBACK_MODEL` | `mimo-v2.6-pro` | Fallback provider model |
| `FAST_API_URL` | `""` | Optional OpenAI-compatible provider serving the fast tier on its own quota (for example `https://api.stepfun.ai/step_plan/v1/chat/completions`); pass `FAST_API_KEY` from a secret |
| `FAST_MODEL` | `""` | Fast-tier provider model (for example `step-5`); replaces `ZAI_MODEL_FAST` when the fast-tier provider is enabled (`FAST_API_KEY` and `FAST_API_URL` must also be set) |
| `ZAI_REASONING_EFFORT` | `high` | Reasoning effort for supported models: `low`, `high`, or `max` |
| `ZAI_MAX_OUTPUT_TOKENS` | `32768` | Maximum output tokens per request |
| `ZAI_REQUEST_TIMEOUT_SECONDS` | `900` | Inactivity timeout between response bytes; range 60–3600 seconds |
| `ZAI_REVIEWER_NAME` | `Security Bot` | Name in comment header |
| `ZAI_THREAD_SIMILARITY_THRESHOLD` | `0.7` | Thread matching strictness (higher = stricter) |
| `ZAI_SYSTEM_PROMPT` | `You are an expert...` | Custom system prompt |
| `EXCLUDE_PATTERNS` | `*.lock,dist/**` | Comma-separated file patterns to omit |
| `MAX_DIFF_CHARS` | `200000` | Optional total diff budget; `0` is unlimited |
| `MAX_CHUNK_CHARS` | `25000` | Initial patch-character budget per streaming request |
| `ZAI_REVIEW_MODE` | `full` | Review scope: `full`, `incremental`, or `hybrid` |
| `ZAI_UNCHANGED_AUDIT_CHARS` | `25000` | Older PR patch-character budget rotated into hybrid follow-ups; `0` disables |

**Benefits:** Customize without editing workflow, change settings without committing, same workflow across environments.

#### Organization-Level Variables

For multi-repository setups, configure at the organization level to apply settings across all repositories.

</details>

<details>
<summary>🔬 Advanced Configuration</summary>

#### Thread Similarity Threshold

- **Range:** `0.0` to `1.0`
- **Default:** `0.6`
- **Higher values** (e.g., `0.8`): More strict, creates new threads more often
- **Lower values** (e.g., `0.4`): More permissive, replies to existing threads more often

#### Repository Preferences

- Add `actions/checkout` before this action if you maintain `.zai-feedback.json` or `.zai-review.yaml`
- `ZAI_COMMIT_FEEDBACK` is retained as a deprecated compatibility input and has no effect

#### System Prompt

The default prompt instructs the AI to:
- Review code changes with clear, actionable feedback
- Focus on bugs, logic errors, security issues, and meaningful improvements
- Skip trivial style comments
- Use severity markers: `[BLOCKER]`, `[CRITICAL]`, `[Major]`, `[Minor]`, `[Info]`
- Emit inline suggestions: `[[suggestion:path:file:line:...]]`

```yaml
ZAI_SYSTEM_PROMPT: |
  You are an expert code reviewer. Focus on security and performance.
```

</details>

## 🚀 Advanced Usage

<details>
<summary>Chunking for Large PRs</summary>

Large PRs are automatically split into 25K-character chunks by default:

```
Chunk 1/3 → Z.ai API → Review part 1
Chunk 2/3 → Z.ai API → Review part 2  
Chunk 3/3 → Z.ai API → Review part 3
                    ↓
          Combined comment posted to PR
```

</details>

<details>
<summary>Deduplication Strategies</summary>

The action prevents duplicate comments through:

1. **Cross-chunk deduplication** - Same file:line:body posted only once
2. **Location-aware matching** - Repeated fixes at different locations remain actionable
3. **Thread detection** - Replies to existing threads instead of creating duplicates
4. **Resolved filtering** - Skips suggestions where thread is already resolved

</details>

---

## 📄 Other Resources

- [CONTRIBUTING.md](CONTRIBUTING.md) - Contribution guidelines
- [AGENTS.md](AGENTS.md) - Development documentation for AI assistants
- [CHANGELOG.md](CHANGELOG.md) - Version history
- [LICENSE](LICENSE) - MIT License

## License

Z.ai Code Review is a fork of
[bizzkoot/zai-code-review](https://github.com/bizzkoot/zai-code-review),
which forks [tarmojussila/zai-code-review](https://github.com/tarmojussila/zai-code-review).
The action's own code, including the forks' changes, is released under the
[MIT License](LICENSE) (Copyright (c) 2026 Tarmo Jussila). The committed
bundle in `dist/` includes third-party npm packages (the GitHub Actions
toolkit, Octokit, undici with its embedded llhttp, and others) and the
webpack runtime, which keep their own MIT, ISC or Apache-2.0 licenses.
Their notices ship in `dist/licenses.txt`, which `npm run build`
regenerates.
