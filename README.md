# plan-and-pace-guard

A DeepSeek Harness plugin (v1.3.0) that stops an agent from writing before it thinks, prevents blind edit/verification loops, and lets you tune pacing, subagent budgets, and request-level acceleration live without restarting DSH.

What it does:

1. Injects a profile-aware pacing & subagent/review strategy section into the system prompt (`renderGuidance(effective)`).
2. Registers the `submit_plan` tool plus five synchronous gates (A–E) that block specific bad moves before execution.
3. Listens on `tools/post-execute` and injects corrective notices on repeated micro-reads, write-run-fix loops, pre-edit serial shell probing, repeated command failures, or approaching verification limits.
4. Provides **Turbo request-level acceleration** (`host/turbo.js`): hooks `llm/stream` and whitelisted `fetch` calls to enforce `submit_plan` or inject mid-conversation discipline/review-convergence anchors.
5. Ships an in-app **Settings panel**, a bottom-left **`ProfileCapsule` (`轻量 | 标准 | 严格`)**, a **GitHub version checker & one-click updater**, and the bundled **`rigorous-review` skill**.

## Five synchronous gates (A–E)

| Gate | Config key | Fires when | Behavior |
|---|---|---|---|
| A | `gates.a` | A code file (`.py/.js/.ts/.ps1/.sh/...`) is written before `submit_plan` was ever called | Blocks once per state (default `false` in `light`, `true` in `standard`/`strict`) |
| B | `gates.b` | A 3rd distinct code file is written and is outside the recorded plan / not yet read | Blocks once per state |
| C | `gates.c` | The same code file is modified `maxScriptWrites` (default `4`) times in one phase without a passing verification command (`exit 0`) or a fresh `submit_plan` | Blocks the next write until reset |
| D | `gates.d` | Writing a code file inside a temp directory (`os.tmpdir()` / `Temp` / `tmp`) | Blocks every time; instructs agent to use a single inline command instead |
| E | `gates.e` | After modifying project code, shell commands exceed `maxPostEditVerifySteps` (per-batch cap) or `maxTotalPostEditVerifySteps` (per-phase cap) | Circuit-breaks further verification commands (`0` disables a cap) |

`submit_plan`, read-only tools, non-code files (`.json`, `.md`, ...), and unregistered tool names are always allowed through.

Gate C resets on a passing shell command (`exit 0`) or a new `submit_plan`. Gate E's per-batch counter (`postEditVerifySteps`) resets on a new project-code edit or `submit_plan`, while `totalPostEditVerifySteps` accumulates within the current phase and resets when `submit_plan` is called.

## What it warns about (`tools/post-execute`)

- Reading the same file `microReadTimes` (default `3`) times in a row with each result under `microReadWindow` (default `2500`) characters.
- A write right after a failed command targeting code (write-run-fix loop).
- The `maxScriptWrites`-th (default 4th) modification of a code file in a phase (soft reminder once per file).
- `cmdFailureTimes` (default `2`) consecutive command failures not matching `envNoisePatterns`.
- Three or more consecutive shell probes before any project code edit (`preEditShellSteps >= 3`).
- Reaching `limit - 1` or `limit` post-edit verification steps (warns that the next shell verification will be blocked by Gate E).

Notices land in `additionalContexts` as a user message with `source.form = 'notice'`. They are advisory; nothing is blocked by them.

## Three-tier profiles, subagent budgets & `ProfileCapsule`

Switch between `light` (`轻量`), `standard` (`标准`, default), and `strict` (`严格`) at any time—either from the **bottom-left `ProfileCapsule` slider** in the conversation input (`conversation.input.left` slot, click/drag/arrow keys) or inside Settings → Plugins → plan-and-pace-guard.

Each profile (`profiles.<id>`) independently defines:

| Profile | `guidanceMode` | Gate A | `maxPostEditVerifySteps` / `Total` | `subagents.maxWorkerSubagents` | `subagents.reviewSubagentCount` | `reviewTier` | Default `turbo.forcePlanMode` |
|---|---|---|---|---|---|---|---|
| `light` (`轻量`) | `fast` | `false` | `2` / `3` | `0` | `0` | `L1` | `off` |
| `standard` (`标准`) | `standard` | `true` | `2` / `3` | `2` | `1` | `L2` | `off` |
| `strict` (`严格`) | `rigorous` | `true` | `2` / `4` | `3` | `2` | `L3` | `off` |

Orthogonal controls inside each profile:
- `subagents.maxWorkerSubagents` (`0–8`): caps parallel worker subagents spawned by the main session (`0` means no worker subagents).
- `subagents.reviewSubagentCount` (`0–4`): independently sets the number of read-only review subagents (`0` means self-check only).
- `reviewTier` (`L1` / `L2` / `L3`): sets review depth independently of subagent count (`L1` quick self-check, `L2` mid-level falsification, `L3` strict adversarial review).

### How `profiles.<id>` overrides top-level config

At runtime, `getEffectiveConfig(config)` resolves the active profile (`profiles[activeProfile]`) and overrides top-level `guidance`, `guidanceMode`, `gates`, `maxPostEditVerifySteps`, `maxTotalPostEditVerifySteps`, and profile-scoped `turbo` fields (`enabled`, `forcePlanMode`, `forcePlanAfterSteps`, `forcePlanEffort`, `periodicAnchorEveryN`, `reviewAnchorEveryN`). Global fields—`sectionOrder`, `maxScriptWrites`, `microReadWindow`, `microReadTimes`, `cmdFailureTimes`, `cooldownSteps`, `toolsets`, `envNoisePatterns`, `turbo.whitelistHosts`, and `turbo.debugLog`—remain shared across all profiles.

For backward compatibility, a `PUT`/`POST` patch that sets top-level `guidance`, `gates`, `maxPostEditVerifySteps`, `maxTotalPostEditVerifySteps`, or `turbo` without specifying `profiles` or `activeProfile` automatically mirrors those values onto the currently active profile.

## Turbo request-level acceleration

`host/turbo.js` hooks `llm/stream` (propagating per-session state via `AsyncLocalStorage`, including across async stream iteration) and intercepts whitelisted `globalThis.fetch` POST requests (`turbo.whitelistHosts`, default `['api.commandcode.ai', 'api.deepseek.com']`, including localhost proxy URLs):

- Supports OpenAI-compatible `/chat/completions` and DeepSeek Anthropic `/messages` payloads.
- **`forcePlanMode`**: `'off'` (default for both top-level and profiles), `'after-read'` (waits `forcePlanAfterSteps`, default `1`, then forces `submit_plan`), or `'first-step'`. Trivial/non-coding calls are skipped via `assessWorkloadForForcePlan`, and read-only review subagent sessions (`isReadOnlyReviewContext`) are never forced to call `submit_plan`.
- **`forcePlanEffort`**: `'keep'` (preserves reasoning effort and cache prefix) or `'low'` (sets low effort on the planning turn).
- **Periodic & review anchors**: `periodicAnchorEveryN` (`0` = off) and `reviewAnchorEveryN` (default `4`) inject mid-conversation pace or read-only review-convergence reminders.
- **Automatic HTTP 400 / 422 fallback**: if an upstream endpoint rejects a rewritten payload with HTTP 400 or 422, Turbo retries immediately with the original body and records the fallback.
- **Diagnostics**: `GET /api/plan-and-pace-guard/turbo/diag` returns `{ ok: true, config, stats }` (call counts, skip reasons, fallback stats, last seen host, tracked sessions). Setting `turbo.debugLog: true` writes request diagnostics to `turbo.log` in `dataDir`.

## Settings panel, HTTP API & auto-updater

Open **Settings → Plugins → plan-and-pace-guard** (`plugins.bundle.config` slot). The UI uses `React.createElement` via `window.__ModuleLoader__.load({ id, factory })` with host DSH CSS variables (zero build step, zero third-party packages).

### Config API: `GET` / `PUT` / `POST /api/plan-and-pace-guard/config`

- `GET` returns:
  `{ ok, config, effective, defaults, missing, version, route, capabilities, skill, turbo }`
  where `config` is the merged stored config, `effective` is `getEffectiveConfig(config)`, and `turbo` is the live diagnostic snapshot.
- `PUT` / `POST` validates via `validateConfigPatch`, hot-updates the live adapter (`config`, `effective`, `toolsets`, `envNoiseRe`, `turbo`, and re-registers the prompt section if `sectionOrder` / `guidance` changed), and atomically writes `<DSH_HOME>/plugin-data/plan-and-pace-guard/config.json`.
  Response adds `{ persisted, path }`. Merge order: `DEFAULT_CONFIG < cordis.patch.yml < config.json < panel submission`.

### Version detection & one-click updater

- `GET /api/plan-and-pace-guard/version` (pass `?force=1` or `?force=true` to bypass the 60 s cache): compares the running version and on-disk `package.json` against GitHub latest Release and `main` branch `package.json`, and detects whether the plugin is installed as a `git` clone or `package` directory.
- `POST /api/plan-and-pace-guard/version/update`: runs `git fetch && git pull --ff-only` (when clean in `git` mode) or downloads and preflight-validates the Release/main `.tgz` before backing up and replacing payload files (with rollback on error). When `ctx.hmr.reconcileProfile` is available, it schedules a hot reload; otherwise it reports `reloadMode: 'restart-required'`.

## Built-in skill: `rigorous-review`

`skills/rigorous-review/SKILL.md` is bundled with the plugin and provides risk-tiered review and unstick rules (execution-level checks first, single flat read-only review layer with no nested descendant reviewers, `Blocker`/`Major`/`Minor` closure with runnable repro or `path:line` evidence, two-strikes unstick probe, and five-level blast-radius statements). `templates/AGENTS-review-template.md` remains available for workspaces that prefer inline `AGENTS.md` rules.

## How this differs from neighbours

| Plugin | Focus | Overlap with this one |
|---|---|---|
| `dsh-agent-loop-guard` | Stops an agent from repeating the same tool call verbatim | Loop detection only; no plan gate, profile system, or threshold tuning |
| `dsh-plan-mode-plus` | Structured planning UI and plan-mode state | Planning workflow; this plugin enforces plan/pace gates and subagent/review discipline |
| `dsh-better-debug` | Debug session tooling and inspection | Debugging aids; this plugin is a pacing & discipline guard, not a debugger |

## Install

From a local path (development):

```yaml
# in your profile's cordis.patch.yml
- insert:
    - id: plan-and-pace-guard
      name: plan-and-pace-guard
      config:
        activeProfile: standard
        sectionOrder: 95
```

Or install the package through the plugin manager with a registry spec, a tarball, or a pinned git commit. Because `package.json` declares `dsh.bundle.patch`, `pluginManager.installBundle` treats it as a bundle.

## Configuration

Every field is optional; unknown fields are ignored.

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Master switch; `false` bypasses all five gates, drift notices, guidance, and Turbo |
| `activeProfile` | `'standard'` | Active profile (`'light'` / `'standard'` / `'strict'`) |
| `profiles.<id>` | see table above | Per-profile `label`, `guidance`, `guidanceMode`, `gates` (`a`–`e`), `maxPostEditVerifySteps`, `maxTotalPostEditVerifySteps`, `turbo`, `subagents`, `reviewTier` |
| `guidance` | `true` | Top-level fallback for static guidance registration |
| `sectionOrder` | `95` | Sort order of the system prompt section (`0–1000`) |
| `maxScriptWrites` | `4` | Gate C threshold (`1–50`); the `(N+1)`th write is blocked |
| `microReadWindow` | `2500` | Character count under which a read counts as "micro" (`200–20000`) |
| `microReadTimes` | `3` | Consecutive micro-reads before a notice (`2–20`) |
| `cmdFailureTimes` | `2` | Consecutive failures before a notice (`2–20`) |
| `cooldownSteps` | `3` | Steps to stay quiet after emitting a notice (`1–50`) |
| `maxPostEditVerifySteps` | `2` | Top-level fallback for Gate E per-batch verify limit (`0–20`; profile default is `2`) |
| `maxTotalPostEditVerifySteps` | `3` | Top-level fallback for Gate E per-phase cumulative verify limit (`0–50`; profile default is `3`/`3`/`4`) |
| `gates.a` – `gates.e` | `true` | Top-level fallback toggles for gates A–E |
| `toolsets.extraMutate` | `[]` | Extra tool names treated as file mutation |
| `toolsets.extraShell` | `[]` | Extra tool names treated as shell |
| `toolsets.extraReadonly` | `[]` | Extra tool names treated as read-only |
| `envNoisePatterns` | `[]` | Replace the built-in environment-noise regex; empty keeps the default |
| `turbo.enabled` | `true` | Enable/disable Turbo request-level acceleration (profile-overridable) |
| `turbo.forcePlanMode` | `'off'` | `'off'` / `'after-read'` / `'first-step'` |
| `turbo.forcePlanAfterSteps` | `1` | Steps before `'after-read'` forces `submit_plan` (`0–50`) |
| `turbo.forcePlanEffort` | `'keep'` | `'keep'` or `'low'` effort on forced planning turns |
| `turbo.periodicAnchorEveryN` | `0` | Inject general pace anchor every N steps (`0–50`, `0` = off) |
| `turbo.reviewAnchorEveryN` | `4` | Inject read-only review convergence anchor every N steps (`0–50`, `0` = off) |
| `turbo.whitelistHosts` | `['api.commandcode.ai', 'api.deepseek.com']` | Upstream hostnames eligible for Turbo payload rewriting |
| `turbo.debugLog` | `false` | Write Turbo diagnostics to `<dataDir>/turbo.log` |

## Architecture

```
index.js                      entry: name / inject / apply only
cordis.patch.yml              bundle patch descriptor
assets/icon.svg               plugin icon
client/index.js               zero-build Settings panel + ProfileCapsule (host React + CSS variables)
host/
  adapter.js                  only file that wires ctx hooks, tools, systemPrompt, and HTTP routes
  caps.js                     existence-and-shape probes, never behaviour
  store.js                    config.json read/write with atomic replace
  turbo.js                    llm/stream + fetch hook + /turbo/diag route
  updater.js                  GitHub version check + git/tgz auto-update + HMR reload
core/                         pure logic, zero ctx references
  classify.js                 tool classification, path normalization, env-noise regex
  config.js                   defaults, profile resolution, mergeConfig, validateConfigPatch
  gates.js                    five synchronous gates (A–E) + applyPlan
  guidance.js                 profile-aware guidance & subagent/review-tier renderer
  notices.js                  UserMessage notice builder
  pace.js                     post-execute drift & verification-budget tracker
  state.js                    per-agent/session state store (WeakMap / Map)
  turbo-rewriter.js           protocol detection, workload gate, payload rewriting
  turbo-state.js              bounded per-session Turbo state & diagnostics
  version.js                  SemVer parser/comparator & version status decision
schema/
  plan-parameters.js          submit_plan parameter schema & description
  plan-output.js              submit_plan output schema & renderer
skills/rigorous-review/
  SKILL.md                    bundled review & unstick skill
templates/
  AGENTS-review-template.md   legacy AGENTS.md template
test/
  canary.mjs                  contract canary against mocked host services (5 s budget)
selftest.mjs                  unit & integration test suite (no host required)
loadertest.mjs                real cordis Context loader test with mocked sibling services
```

Every registration in `host/adapter.js` is wrapped in `try/catch`. Missing host APIs degrade cleanly without aborting startup.

## Tests

```powershell
# 1. Unit & integration suite (no host required)
npm test

# 2. Real cordis Context + mock sibling services (requires Electron binary as Node to read app.asar)
$env:ELECTRON_RUN_AS_NODE='1'
cmd /c '"<install>\DeepSeek Harness.exe" loadertest.mjs'

# 3. Contract canary against mocked host services (5 s hard budget, requires Electron binary)
$env:ELECTRON_RUN_AS_NODE='1'
cmd /c '"<install>\DeepSeek Harness.exe" test/canary.mjs'
```

`selftest.mjs` prints `ALL PASS`, `loadertest.mjs` prints `LOADER PASS`, and `test/canary.mjs` prints `CANARY PASS` and writes `test/canary-report.json`.

### What the canary does not prove

The canary verifies contract shapes against mocked services (`register` `output { schema, render }`, synchronous `guard`, finite `section` order, `post-execute` `additionalContexts`, and per-agent state isolation). It does **not** prove the guard stops a live model—verify that in a real session by editing a `.py` file before `submit_plan` (Gate A blocks once) or editing the same file five times without verification (soft reminder at 4th, Gate C block at 5th).

## Compatibility

`engines.dsh` is `>=0.2.2-rc.5 <0.3.0`, and `engines.node` is `>=20.3.0`. `engines.dsh` is the sole compatibility judge; no `peerDependencies` are declared.

## Troubleshooting

- `[plan-and-pace-guard] degraded capabilities: ...`: those host APIs were missing at load time; the plugin continues with degraded features.
- `webServer.register missing; settings panel falls back to in-memory only`: the host has no HTTP route service; config, version, and turbo diag routes are skipped.
- `config.json 解析失败，忽略`: invalid JSON on disk; delete `config.json` and save once from the panel to rewrite it.
- Saving reports `persisted: false`: the data directory could not be created or written; values remain live in memory until restart.
- `prompt section "plan-and-pace-guard" is already registered`: another copy of the plugin is loaded in the same scope.
- Turbo rewrites not triggering: inspect `GET /api/plan-and-pace-guard/turbo/diag` (`fetchSkippedNoStore`, `fetchSkippedHost`, `skippedWorkloadCalls`, `fallbackCount`) and verify the upstream hostname is in `turbo.whitelistHosts`.

## License

MIT. See `LICENSE`.
