# plan-and-pace-guard

一个 DeepSeek Harness 插件（v1.3.0）：拦住「手比脑快」与「无休止盲改/刷验证」，并支持三档节奏切换、正交子代理与审查深度配置、请求级 Turbo 加速与免重启热更新。

它做五件事：

1. 按当前生效档位往系统提示词注入节奏规范与子代理/审查策略（`renderGuidance(effective)`）。
2. 注册 `submit_plan` 工具，外加五道同步闸门（A–E），在工具执行前拦住明确的坏动作。
3. 监听 `tools/post-execute`，发现连续碎步读、写-跑-修循环、改码前连续串行 Shell 探针、命令连败或验证步数逼近上限时注入纠偏提醒。
4. 提供 **Turbo 请求级加速**（`host/turbo.js`）：挂载 `llm/stream` 与白名单 `fetch` 钩子，按策略强制首轮/先读后定盘，或在长会话/只读审查会话中注入收敛锚点。
5. 自带零构建**设置面板**、输入框左下角 **`ProfileCapsule` 三档胶囊（`轻量 | 标准 | 严格`）**、**GitHub 实时版本检测与一键更新**，以及内置 **`rigorous-review` 技能**。

## 五道同步闸门（A–E）

| 闸门 | 配置键 | 触发条件 | 行为 |
|---|---|---|---|
| A | `gates.a` | 代码文件（`.py/.js/.ts/.ps1/.sh/...`）在从未调用 `submit_plan` 前就被写 | 每个状态最多拦一次（`light` 档默认关闭，`standard`/`strict` 默认开启） |
| B | `gates.b` | 写入第 3 个不同的代码文件，且不在已记录计划内（也未先读过） | 每个状态最多拦一次 |
| C | `gates.c` | 同一代码文件在一个阶段内已连续改 `maxScriptWrites`（默认 `4`）次，期间没有跑通验证命令（`exit 0`）也没重新定盘 | 硬拦下一次写入，直到跑通验证或重定盘 |
| D | `gates.d` | 往系统临时目录（`os.tmpdir()` / `Temp` / `tmp`）写入代码脚本 | 每次必拦，引导改用单条内联命令（如 `node -e` / 单条 `pwsh` 合批脚本）一次直出结果 |
| E | `gates.e` | 改过项目代码后，验证命令超出单轮连续上限 `maxPostEditVerifySteps` 或本阶段累计上限 `maxTotalPostEditVerifySteps` | 熔断后续验证命令（设为 `0` 表示关闭对应上限） |

`submit_plan`、只读工具、非代码文件（`.json`、`.md` 等）以及未注册的工具名永远放行。

闸门 C 由「跑通一条 shell 命令（`exit 0`）」或「重新调用 `submit_plan`」解除；闸门 E 的单轮计数 `postEditVerifySteps` 会在修改项目代码或调用 `submit_plan` 后归零，而 `totalPostEditVerifySteps` 在本阶段内累计，并在调用 `submit_plan` 后重置本阶段验证预算。

## 只提醒、不拦截的情形（`tools/post-execute`）

- 连续 `microReadTimes`（默认 `3`）次小口读取同一文件，且每次结果小于 `microReadWindow`（默认 `2500`）字符。
- 一条命令失败后紧接着改写代码（写-跑-修循环）。
- 一个阶段内第 `maxScriptWrites`（默认第 4）次修改同一代码文件：软提醒，每个文件发一次。
- 连续 `cmdFailureTimes`（默认 `2`）次命令非零失败，且不命中 `envNoisePatterns`。
- 改码前连续执行 `>= 3` 次串行 Shell 探针（`preEditShellSteps >= 3`）。
- 改码后验证步数达到 `上限 - 1` 或已达上限（预告下一次验证将被闸门 E 硬拦）。

提醒以 user 消息形式落在 `additionalContexts`，`source.form = 'notice'`。它们只是建议，不拦任何调用。

## 三档模式、正交子代理/审查控制与左下角 `ProfileCapsule`

可在任意时刻切换 `light`（轻量）、`standard`（标准，默认）与 `strict`（严格）三档——既可以在对话输入框左下角直接拖动/点击/键盘方向键切换 **`ProfileCapsule`（`轻量 | 标准 | 严格`）**（挂载在 `conversation.input.left` 槽位），也可以在「设置 → 插件 → plan-and-pace-guard」里配置与切换。

各档位（`profiles.<id>`）默认值：

| 档位 | `guidanceMode` | 闸门 A | `maxPostEditVerifySteps` / 本阶段上限 | `subagents.maxWorkerSubagents` | `subagents.reviewSubagentCount` | `reviewTier` | 默认 `turbo.forcePlanMode` |
|---|---|---|---|---|---|---|---|
| `light`（轻量） | `fast` | `false` | `2` / `3` | `0` | `0` | `L1` | `off` |
| `standard`（标准） | `standard` | `true` | `2` / `3` | `2` | `1` | `L2` | `off` |
| `strict`（严格） | `rigorous` | `true` | `2` / `4` | `3` | `2` | `L3` | `off` |

档位内正交的三项子代理与审查控制：
- `subagents.maxWorkerSubagents`（`0–8`）：控制主会话最多并行派生的执行子代理上限（`0` 表示主会话直接完成）。
- `subagents.reviewSubagentCount`（`0–4`）：独立控制只读审查子代理数量（`0` 表示不派独立审查子代理，由主会话自查）。
- `reviewTier`（`L1` / `L2` / `L3`）：独立控制审查深度（`L1` 快速自查、`L2` 中档证伪审查、`L3` 严格对抗审查），与审查子代理数量解耦。

### `profiles.<id>` 如何覆盖顶层配置

运行期通过 `getEffectiveConfig(config)` 将当前激活档位 `profiles[activeProfile]` 展开为生效配置：**档位内的 `guidance`、`guidanceMode`、`gates`（A–E）、`maxPostEditVerifySteps`、`maxTotalPostEditVerifySteps` 以及档位级 `turbo`（`enabled`、`forcePlanMode`、`forcePlanAfterSteps`、`forcePlanEffort`、`periodicAnchorEveryN`、`reviewAnchorEveryN`）会覆盖顶层同名兜底字段**；而全局阈值（`sectionOrder`、`maxScriptWrites`、`microReadWindow`、`microReadTimes`、`cmdFailureTimes`、`cooldownSteps`）、`toolsets`、`envNoisePatterns`、`turbo.whitelistHosts` 与 `turbo.debugLog` 在各档位间共享。

为兼容旧版调用方，通过 `PUT`/`POST` 只提交顶层 `guidance`、`gates`、`maxPostEditVerifySteps`、`maxTotalPostEditVerifySteps` 或 `turbo` 且未传 `profiles` / `activeProfile` 时，服务端会自动把改动同步映到当前激活档位。

## Turbo 请求级加速

`host/turbo.js` 挂载 `llm/stream`（通过 `AsyncLocalStorage` 跨异步流迭代传递会话上下文）并拦截白名单 `globalThis.fetch` POST 请求（`turbo.whitelistHosts`，默认 `['api.commandcode.ai', 'api.deepseek.com']`，支持本地代理 URL 解包）：

- 兼容 OpenAI `/chat/completions` 与 DeepSeek Anthropic `/messages` 两种请求协议。
- **`forcePlanMode`**：支持 `'off'`（顶层与三档默认值）、`'after-read'`（先允许读取 `forcePlanAfterSteps` 步（默认 `1`）后再强制 `submit_plan`）与 `'first-step'`。内置 `assessWorkloadForForcePlan` 跳过非编程/轻量管理调用，且只读审查子代理上下文（`isReadOnlyReviewContext`）不会被强制调用 `submit_plan`。
- **`forcePlanEffort`**：`'keep'`（保持原推理挡位与缓存前缀）或 `'low'`（计划步临时降为低推理挡位）。
- **周期与审查收敛锚点**：`periodicAnchorEveryN`（默认 `0` 关闭）与 `reviewAnchorEveryN`（默认 `4`）在长会话或只读审查流中定期注入纪律/收敛提醒。
- **HTTP 400 / 422 自动回退**：若上游对改写后的请求体返回 400 或 422，Turbo 立即用原始请求体重试并记入诊断统计。
- **诊断接口**：`GET /api/plan-and-pace-guard/turbo/diag` 返回 `{ ok: true, config, stats }`（调用总数、改写/跳过/回退计数、最近命中主机、活跃追踪会话数等）；开启 `turbo.debugLog` 后会把诊断日志写入数据目录的 `turbo.log`。

## 设置面板、HTTP 接口与版本更新

路径：**设置 → 插件 → plan-and-pace-guard**（注册在 `plugins.bundle.config` 槽位）。`client/index.js` 采用零构建手写 `React.createElement` 与 `window.__ModuleLoader__.load({ id, factory })`，只使用宿主 `react` 与 DSH CSS 变量，明暗主题自动跟随。

### 配置接口：`GET` / `PUT` / `POST /api/plan-and-pace-guard/config`

- `GET` 返回完整状态快照：
  `{ ok, config, effective, defaults, missing, version, route, capabilities, skill, turbo }`
  其中 `config` 为合并后的完整配置，`effective` 为当前档位展开后的生效配置，`turbo` 为 Turbo 实时诊断快照。
- `PUT` / `POST` 使用 `validateConfigPatch` 校验，就地热更新内存中的 `config`、`effective`、`toolsets`、`envNoiseRe`、`turbo` 及提示词段落，并原子写入 `<DSH_HOME>/plugin-data/plan-and-pace-guard/config.json`，响应额外附带 `{ persisted, path }`。合并优先级：`DEFAULT_CONFIG < cordis.patch.yml < config.json < 面板提交值`。

### GitHub 实时版本检测与一键更新

- `GET /api/plan-and-pace-guard/version`（支持 `?force=1` / `?force=true` 跳过 60 秒缓存）：对比当前运行版本、磁盘 `package.json` 版本与 GitHub 最新 Release / `main` 分支 `package.json`，并自动识别 `git` 仓库或 `package` 目录安装方式、工作区是否干净及落后状态。
- `POST /api/plan-and-pace-guard/version/update`：执行一键更新。`git` 模式要求工作区干净并走 `git fetch` + `git pull --ff-only`；`package` 模式下载 `.tgz`（上限 20 MB）到临时目录解压并通过动态 `import()` 预检 `apply()`，随后带备份回滚覆盖插件文件。若宿主提供 `ctx.hmr.reconcileProfile`，会在响应后触发无重启热重载；否则提示需要重启或手动重载 DSH。

## 内置技能：`rigorous-review`

`skills/rigorous-review/SKILL.md` 随插件打包，提供风险定档、执行层 Fuzz/边界先查错、单层扁平只读审查（禁止派生孙代理）、`Blocker`/`Major`/`Minor` 实证闭环、两步脱困探针与五级影响面声明规则。旧的 `templates/AGENTS-review-template.md` 原样保留，供习惯直接贴进工作区 `AGENTS.md` 的用户使用。

## 与邻居插件的差别

| 插件 | 侧重 | 与本插件的关系 |
|---|---|---|
| `dsh-agent-loop-guard` | 拦住原地重复的同一条工具调用 | 只做循环检测；没有定盘闸门、三档配置与 Turbo 加速 |
| `dsh-plan-mode-plus` | 计划模式的界面与状态流转 | 做计划流程本身；本插件聚焦写码前定盘、步数熔断与子代理/审查策略 |
| `dsh-better-debug` | 调试会话与检视工具 | 调试辅助；本插件是节奏闸门，不是调试器 |

## 安装

从本地路径（开发态）：

```yaml
# 写进 profile 的 cordis.patch.yml
- insert:
    - id: plan-and-pace-guard
      name: plan-and-pace-guard
      config:
        activeProfile: standard
        sectionOrder: 95
```

或用插件管理器以 registry 包名、tarball、固定 commit 的 git 源安装。因 `package.json` 声明了 `dsh.bundle.patch`，`pluginManager.installBundle` 会将其作为 bundle 处理。

## 配置

全部字段可选，未知字段会被忽略。

| 键 | 默认值 | 含义 |
|---|---|---|
| `enabled` | `true` | 插件总闸；设为 `false` 时立即放行所有五道闸门、纠偏提醒、引导分段与 Turbo |
| `activeProfile` | `'standard'` | 当前激活档位（`'light'` / `'standard'` / `'strict'`） |
| `profiles.<id>` | 见上文档位表 | 分档定义：`label`、`guidance`、`guidanceMode`、`gates`（A–E）、`maxPostEditVerifySteps`、`maxTotalPostEditVerifySteps`、`turbo`、`subagents`、`reviewTier` |
| `guidance` | `true` | 顶层兜底：是否注册静态节奏规范段 |
| `sectionOrder` | `95` | 提示词段落排序值（`0–1000`） |
| `maxScriptWrites` | `4` | 闸门 C 阈值（`1–50`），第 `N+1` 次写入被拦 |
| `microReadWindow` | `2500` | 少于多少字符算「小口读」（`200–20000`） |
| `microReadTimes` | `3` | 连续几次小口读后提醒（`2–20`） |
| `cmdFailureTimes` | `2` | 连续几次失败后提醒（`2–20`） |
| `cooldownSteps` | `3` | 发出提醒后保持安静的步数（`1–50`） |
| `maxPostEditVerifySteps` | `2` | 顶层兜底：闸门 E 改码后单轮验证上限（`0–20`；三档默认为 `2`） |
| `maxTotalPostEditVerifySteps` | `3` | 顶层兜底：闸门 E 改码后本阶段累计验证上限（`0–50`；三档默认为 `3`/`3`/`4`） |
| `gates.a` – `gates.e` | `true` | 顶层兜底：五道闸门独立开关 |
| `toolsets.extraMutate` | `[]` | 额外视为「写文件」的工具名 |
| `toolsets.extraShell` | `[]` | 额外视为「执行命令」的工具名 |
| `toolsets.extraReadonly` | `[]` | 额外视为「只读」的工具名 |
| `envNoisePatterns` | `[]` | 替换内置环境噪音正则；留空使用默认值 |
| `turbo.enabled` | `true` | 是否启用 Turbo 请求级加速（可被档位覆盖） |
| `turbo.forcePlanMode` | `'off'` | 强制计划模式：`'off'` / `'after-read'` / `'first-step'` |
| `turbo.forcePlanAfterSteps` | `1` | `'after-read'` 模式下允许先读几步再强制计划（`0–50`） |
| `turbo.forcePlanEffort` | `'keep'` | 计划步推理挡位：`'keep'` 或 `'low'` |
| `turbo.periodicAnchorEveryN` | `0` | 每 N 步注入一次周期节奏锚点（`0–50`，`0` 关闭） |
| `turbo.reviewAnchorEveryN` | `4` | 只读审查每 N 步注入一次收敛锚点（`0–50`，`0` 关闭） |
| `turbo.whitelistHosts` | `['api.commandcode.ai', 'api.deepseek.com']` | 允许 Turbo 改写请求体的上游主机白名单 |
| `turbo.debugLog` | `false` | 是否将 Turbo 诊断日志写入 `<dataDir>/turbo.log` |

## 分层架构

```
index.js                      入口：只有 name / inject / apply
cordis.patch.yml              bundle 补丁声明
assets/icon.svg               插件图标
client/index.js               零构建设置面板 + 左下角 ProfileCapsule（宿主 React + CSS 变量）
host/
  adapter.js                  唯一统筹 ctx 钩子、工具、systemPrompt 与 HTTP 路由的文件
  caps.js                     只探测存在性与形状，不探测行为
  store.js                    config.json 读写，原子替换
  turbo.js                    llm/stream + fetch 钩子 + /turbo/diag 路由
  updater.js                  GitHub 版本检测 + git/tgz 一键自更新 + HMR 热重载
core/                         纯逻辑层，零 ctx 引用
  classify.js                 工具分类、路径归一化、环境噪音正则
  config.js                   默认配置、三档展开、mergeConfig 与 validateConfigPatch
  gates.js                    五道同步闸门（A–E）与 applyPlan
  guidance.js                 按档位与子代理/审查策略渲染提示词
  notices.js                  UserMessage 提醒构造器
  pace.js                     运行期碎步/返工/验证预算追踪
  state.js                    按 agent/session 隔离的状态存储（WeakMap / Map）
  turbo-rewriter.js           协议识别、工作量门控与请求体改写
  turbo-state.js              有界会话级 Turbo 状态与诊断统计
  version.js                  SemVer 解析比较与版本状态判定
schema/
  plan-parameters.js          submit_plan 参数 schema 与描述
  plan-output.js              submit_plan 输出 schema 与渲染器
skills/rigorous-review/
  SKILL.md                    随插件打包的内置审查与脱困技能
templates/
  AGENTS-review-template.md   传统工作区 AGENTS.md 模板
test/
  canary.mjs                  针对 mock 宿主服务的契约金丝雀（5 秒硬预算）
selftest.mjs                  无需宿主的单元与集成测试套件
loadertest.mjs                使用随装运行时真 cordis Context 与 mock 兄弟服务的加载测试
```

`host/adapter.js` 里每一处注册都包在 `try/catch` 中，宿主能力缺失时只降级并记录警告，绝不中断宿主启动。

## 测试

```powershell
# 1. 单元与集成测试（无需宿主）
npm test

# 2. 随装运行时的真 cordis Context + 兄弟插件 mock 服务（需用 Electron 二进制读取 app.asar；pwsh 下通过 cmd /c 捕获 GUI 子系统进程输出）
$env:ELECTRON_RUN_AS_NODE='1'
cmd /c '"<安装目录>\DeepSeek Harness.exe" loadertest.mjs'

# 3. 契约金丝雀（5 秒硬预算，需用 Electron 二进制读取 app.asar）
$env:ELECTRON_RUN_AS_NODE='1'
cmd /c '"<安装目录>\DeepSeek Harness.exe" test/canary.mjs'
```

`selftest.mjs` 打印 `ALL PASS`，`loadertest.mjs` 打印 `LOADER PASS`，`test/canary.mjs` 打印 `CANARY PASS` 并写出 `test/canary-report.json`。

### 金丝雀证明不了什么

金丝雀对接的是 mock 服务，证明的是契约形状没挪位置（`register` 要求 `output { schema, render }`、同步 `guard`、有限数 `section` order、`post-execute` 返回 `additionalContexts`、按 agent 状态跨调用留存）。它**不证明**闸门在真实对话中拦住了模型——请在真实会话中验证：未调用 `submit_plan` 直接写 `.py`（闸门 A 拦一次），或连续修改同一文件 5 次不跑验证（第 4 次软提醒、第 5 次闸门 C 硬拦）。

## 兼容性

`engines.dsh` 为 `>=0.2.2-rc.5 <0.3.0`，`engines.node` 为 `>=20.3.0`。`engines.dsh` 是唯一的兼容判据，不声明 `peerDependencies`。

## 排障

- 日志出现 `[plan-and-pace-guard] degraded capabilities: ...`：加载时缺失对应宿主 API，插件降级继续运行。
- 出现 `webServer.register missing; settings panel falls back to in-memory only`：宿主没有 HTTP 路由服务，配置、版本检测与 Turbo 诊断路由不注册。
- 出现 `config.json 解析失败，忽略`：磁盘配置文件不是合法 JSON；删掉后在面板保存一次即可重写。
- 保存返回 `persisted: false`：数据目录创建或写入失败，新配置仅在内存中生效。
- 出现 `prompt section "plan-and-pace-guard" is already registered`：同一作用域加载了重复副本。
- Turbo 未生效：请求 `GET /api/plan-and-pace-guard/turbo/diag` 查看 `fetchSkippedNoStore`、`fetchSkippedHost`、`skippedWorkloadCalls` 与 `fallbackCount`，确认目标域名在 `turbo.whitelistHosts` 内。

## 许可证

MIT，见 `LICENSE`。
