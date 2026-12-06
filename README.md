# plan-and-pace-guard

A DeepSeek Harness plugin that stops an agent from writing before it thinks, and from churning when it should have stopped.

It does three things:

1. Injects a short static pace charter into the system prompt. Never rewritten at runtime, so the KV cache prefix stays stable.
2. Registers a `submit_plan` tool plus three synchronous gates that block a handful of specific bad moves.
3. Listens on `tools/post-execute` and injects a corrective notice when it sees repeated micro-reads, write-run-fix loops, or repeated command failures.

Since 1.1.0 it also ships two things that need no extra setup:

- A **settings panel** on the plugin's page in DSH. Toggle each gate, tune every threshold, edit tool sets and noise patterns, then hit save. Changes apply on the next tool call; no restart.
- The **`rigorous-review` skill**, bundled in `skills/rigorous-review/SKILL.md`. Installing the plugin gives you the graded review and unstick workflow described below.

## Settings panel

Open Settings → Plugins → plan-and-pace-guard. The card is registered on the `plugins.bundle.config` slot, so it lives on the plugin's detail page rather than a new sidebar entry.

What it edits, all of it live:

- Gates: `guidance`, `gates.a`, `gates.b`, `gates.c`.
- Numbers with per-field range checks: `maxScriptWrites`, `microReadWindow`, `microReadTimes`, `cmdFailureTimes`, `cooldownSteps`, `sectionOrder`.
- Lists, comma or newline separated: `toolsets.extraMutate`, `toolsets.extraShell`, `toolsets.extraReadonly`, `envNoisePatterns`.

Saving writes `GET`/`PUT /api/plan-and-pace-guard/config`:

- `GET` returns `{ config, defaults, missing, version }`.
- `PUT` validates through the same `validateConfigPatch` the panel uses, updates the adapter's live `config`, `toolsets` and `envNoiseRe` in place, then persists.

Persistence goes to `<DSH_HOME>/plugin-data/plan-and-pace-guard/config.json`, written atomically. Merge order is `DEFAULT_CONFIG` < `cordis.patch.yml` < `config.json` < panel submission. If the directory is missing or unwritable, the plugin stays in memory-only mode, logs one line, and the panel says so after saving. On a headless host without `webServer`, the route is never registered and the plugin just warns.

The panel needs no build step and no third-party npm package: `client/index.js` is plain `React.createElement` behind `window.__ModuleLoader__.load({ id, factory })`, using only the host's `require('react')` and DSH CSS variables, so it follows light and dark themes.

## Built-in skill: rigorous-review

`skills/rigorous-review/SKILL.md` carries the workspace review and unstick rules that used to be copied into `AGENTS.md` by hand. It covers:

- Risk tiers: low-risk work needs only a real test command; multi-file, state machine, concurrency and persistence work goes through execution-level checking plus a single read-only review pass.
- Execution-level checking first: randomized invariant fuzzing and black-box extreme-boundary cases, so hidden races surface before a reviewer looks.
- One flat read-only review layer, never a second descendant reviewer; every `Blocker`/`Major` needs a runnable reproduction or a `path:line` citation.
- `Blocker` / `Major` / `Minor` closure, with one targeted re-check after fixes.
- Rules ship with their own counter-examples: three inputs that must match and three that must not.
- Real-command evidence before claiming a fix, and the two-strikes unstick rule with a minimal read-only probe.
- Blast-radius statements with five evidence levels.

The skill carries no personal paths, hostnames or accounts. The older `templates/AGENTS-review-template.md` is still shipped unchanged for anyone who prefers to paste rules into a workspace `AGENTS.md`.

Skill discovery depends on the host collecting a bundle's `skills/` directory at install time. If the skill does not show up under Skills right after installing, reload the plugin; the install path already places the file where the filesystem provider scans one directory deep.

## How this differs from neighbours

| Plugin | Focus | Overlap with this one |
|---|---|---|
| `dsh-agent-loop-guard` | Stops an agent from repeating the same tool call verbatim | loop detection only; no plan gate, no threshold tuning |
| `dsh-plan-mode-plus` | Structured planning UI and plan-mode state | planning workflow; this one only requires a plan before code writes |
| `dsh-better-debug` | Debug session tooling and inspection | debugging aids; this one is a pacing guard, not a debugger |

This plugin blocks writes and injects notices; it does not add new tools for planning, looping or debugging beyond `submit_plan`.

## What it actually blocks

| Gate | Fires when | Fires how often |
|---|---|---|
| A | A code file (`.py/.js/.ts/.ps1/.sh/...`) is written before `submit_plan` was ever called | Once per state |
| B | A third distinct code file is written and is not covered by the recorded plan | Once per state |
| C | The same code file has been modified `maxScriptWrites` (default 4) times in one phase without a passing verification command or a fresh plan | Blocks the next write |

`submit_plan`, read-only tools, non-code files (`.json`, `.md`, ...) and unregistered tool names are always allowed through.

Gate C is released by either a successful shell command (`exit 0`) or a new `submit_plan`.

## What it warns about but does not block

- Reading the same file three times in a row with each result under 2500 characters.
- A write right after a failed command targeting the same file (write-run-fix loop).
- The 4th modification of one code file in a phase: soft reminder, once per file.
- Two consecutive command failures that are not environment noise.

Notices land in `additionalContexts` as a user message with `source.form = 'notice'`. They are advisory; nothing is blocked by them.

## Install

From a local path (development):

```yaml
# in your profile's cordis.patch.yml
- insert:
    - id: plan-and-pace-guard
      name: plan-and-pace-guard
      config:
        guidance: true
        sectionOrder: 95
```

Or install the package through the plugin manager with a registry spec, a tarball, or a pinned git commit.

The package declares `dsh.bundle.patch`, so `pluginManager.installBundle` treats it as a bundle. It must be linked or installed into the profile; dropping the folder somewhere is not enough.

## Configuration

Every field is optional. Unknown fields are ignored.

| Key | Default | Meaning |
|---|---|---|
| `guidance` | `true` | Register the static pacing section |
| `sectionOrder` | `95` | Sort order of that section |
| `maxScriptWrites` | `4` | Gate C threshold; the (N+1)th write is blocked |
| `microReadWindow` | `2500` | Character count under which a read counts as "micro" |
| `microReadTimes` | `3` | Consecutive micro-reads before a notice |
| `cmdFailureTimes` | `2` | Consecutive failures before a notice |
| `cooldownSteps` | `3` | Steps to stay quiet after emitting a notice |
| `gates.a` / `gates.b` / `gates.c` | `true` | Turn an individual gate off |
| `toolsets.extraMutate` | `[]` | Extra tool names treated as file mutation |
| `toolsets.extraShell` | `[]` | Extra tool names treated as shell |
| `toolsets.extraReadonly` | `[]` | Extra tool names treated as read-only |
| `envNoisePatterns` | `[]` | Replace the built-in environment-noise regex; empty keeps the default |

Tool classification is the most fragile part: the harness adds, renames and removes tools between versions. Pass extra names here instead of forking the plugin.

## Architecture

```
index.js            entry: name / inject / apply only
host/adapter.js     the only file that touches ctx
host/caps.js        existence-and-shape probes, never behaviour
host/store.js       config.json read/write with atomic replace
core/               pure state machine, zero ctx references
schema/             tool parameter and output contracts
client/index.js     zero-build settings panel (host react + CSS variables)
skills/             bundled skills, collected by the host at install time
```

If a harness update breaks something, the failure is meant to be fixable in `host/adapter.js` alone. `core/` has no host imports at all.

Every registration in the adapter is wrapped in `try/catch`. A rejected tool registration or a colliding prompt section degrades the plugin to a subset of its features and logs one line. It never aborts the host's startup.

## Tests

```bash
# unit behaviour, 32 checks, no host required
node selftest.mjs

# real cordis Context from the installed runtime, mock sibling services
$env:ELECTRON_RUN_AS_NODE='1'
& '<install>/DeepSeek Harness.exe' loadertest.mjs

# 15-assertion contract canary, 5 s hard budget
& '<install>/DeepSeek Harness.exe' test/canary.mjs
```

`selftest.mjs` prints `ALL PASS`, `loadertest.mjs` prints `LOADER PASS`, `test/canary.mjs` prints `CANARY PASS` and writes `canary-report.json`.

### What the canary does not prove

The canary talks to mocked services. It proves the contract shapes did not move: `register` still demands `output { schema, render }`, `guard` is still synchronous, `section` still takes a finite order, `post-execute` still returns `additionalContexts`, and per-agent state still survives across calls.

It does **not** prove the guard actually stops a model. That needs one real session:

1. Open a session and call `edit` on a `.py` file without calling `submit_plan`. You should get blocked once, with a message naming `submit_plan`.
2. Edit the same file five times without running a verification command. You should get a soft reminder at the fourth and a block at the fifth.

Run the canary right after upgrading the harness, before opening DSH. A red assertion id tells you which contract moved; the table in the upstream design notes maps each id to one line of `host/adapter.js`.

## Compatibility

`engines.dsh` is `>=0.2.2-rc.5 <0.3.0`. This range is the sole compatibility judge; `peerDependencies` are ignored whenever `engines.dsh` exists, so none are declared.

Verified against runtime 0.2.2-rc.5. The `0.3.0` upper bound is deliberate: a minor bump in a pre-1.0 harness has broken declared contracts before.

## Troubleshooting

`[plan-and-pace-guard] degraded capabilities: ...` in the log means those host APIs were missing at load time. The plugin keeps working with whatever remains. If the list includes everything, check that `tools` and `systemPrompt` are actually provided by the profile.

`webServer.register missing; settings panel falls back to in-memory only` means the host has no HTTP route service, so the panel can only report state. Gates still work from `cordis.patch.yml` and defaults.

`config.json 解析失败，忽略` means the persisted file is not valid JSON; the plugin drops it and runs on the yml layer plus defaults. Delete the file and save once from the panel to rewrite it.

Saving reports `persisted: false` when the data directory could not be created or written. The new values are live in memory and revert on restart; fix the directory permission first.

`prompt section "plan-and-pace-guard" is already registered` means another copy of the plugin is loaded in the same scope. Remove one.

If the `rigorous-review` skill does not appear after install, reload the plugin so the host re-collects the bundle's `skills/` directory. On hosts that only scan on install, reinstall the bundle once.

Gates never firing in a session where they should: check whether `tools.guard` exists in your harness build. On builds without it the plugin falls back to `tools/pre-execute`; without either, gates are disabled and one warning line says so.

## License

MIT. See `LICENSE`.
