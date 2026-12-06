# plan-and-pace-guard

A DeepSeek Harness plugin that stops an agent from writing before it thinks, and from churning when it should have stopped.

It does three things:

1. Injects a short static pace charter into the system prompt. Never rewritten at runtime, so the KV cache prefix stays stable.
2. Registers a `submit_plan` tool plus three synchronous gates that block a handful of specific bad moves.
3. Listens on `tools/post-execute` and injects a corrective notice when it sees repeated micro-reads, write-run-fix loops, or repeated command failures.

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
core/               pure state machine, zero ctx references
schema/             tool parameter and output contracts
```

If a harness update breaks something, the failure is meant to be fixable in `host/adapter.js` alone. `core/` has no host imports at all.

Every registration in the adapter is wrapped in `try/catch`. A rejected tool registration or a colliding prompt section degrades the plugin to a subset of its features and logs one line. It never aborts the host's startup.

## Tests

```bash
# unit behaviour, 15 checks, no host required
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

`prompt section "plan-and-pace-guard" is already registered` means another copy of the plugin is loaded in the same scope. Remove one.

Gates never firing in a session where they should: check whether `tools.guard` exists in your harness build. On builds without it the plugin falls back to `tools/pre-execute`; without either, gates are disabled and one warning line says so.

## License

MIT. See `LICENSE`.
