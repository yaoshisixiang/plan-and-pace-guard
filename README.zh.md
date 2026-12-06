# plan-and-pace-guard

一个 DeepSeek Harness 插件：拦住「手比脑快」，也拦住「该停手时还在盲改」。

它做三件事：

1. 往系统提示词里放一段静态节奏规范。运行期永不改写，KV cache 前缀保持稳定。
2. 注册 `submit_plan` 工具，外加三道同步闸门，只拦几种明确的坏动作。
3. 监听 `tools/post-execute`，发现连续碎步读、写-跑-修循环、命令连败时注入一条纠偏提醒。

1.1.0 起还附带两样开箱可用的东西：

- **设置面板**：在 DSH 的插件详情页里开关每道闸门、调每个阈值、改工具集与噪音正则，点保存即生效，不用重启。
- **`rigorous-review` 内置技能**：打包在 `skills/rigorous-review/SKILL.md`，装上插件就有分级查错与脱困流程，不用再手工往工作区 `AGENTS.md` 贴规则。

## 设置面板

路径：设置 → 插件 → plan-and-pace-guard。卡片注册在 `plugins.bundle.config` 槽位上，所以它出现在插件详情页，而不是另开一个侧栏入口。

可改的东西全部即时生效：

- 开关：`guidance`、`gates.a`、`gates.b`、`gates.c`。
- 数值（每项都带范围校验）：`maxScriptWrites`、`microReadWindow`、`microReadTimes`、`cmdFailureTimes`、`cooldownSteps`、`sectionOrder`。
- 列表（逗号或换行分隔）：`toolsets.extraMutate`、`toolsets.extraShell`、`toolsets.extraReadonly`、`envNoisePatterns`。

保存走 `GET` / `PUT /api/plan-and-pace-guard/config`：

- `GET` 返回 `{ config, defaults, missing, version }`。
- `PUT` 用面板同一份 `validateConfigPatch` 校验，就地更新适配器的 `config`、`toolsets`、`envNoiseRe`，然后落盘。

持久化写到 `<DSH_HOME>/plugin-data/plan-and-pace-guard/config.json`，原子替换。合并优先级：`DEFAULT_CONFIG` < `cordis.patch.yml` < `config.json` < 面板提交值。目录不存在或不可写时退回纯内存态，打一行日志，面板保存后也会直说「没能落盘」。无头宿主没有 `webServer` 时不注册路由，只 warn。

面板零构建、零第三方 npm 依赖：`client/index.js` 是手写 `React.createElement`，外面套 `window.__ModuleLoader__.load({ id, factory })`，只用宿主的 `require('react')` 和 DSH 的 CSS 变量，因此明暗主题自动跟随。

## 内置技能：rigorous-review

`skills/rigorous-review/SKILL.md` 收录了原先要手抄进 `AGENTS.md` 的审查与脱困规则：

- 风险定档：低风险只要跑一条真命令；多文件特性、状态机、并发、持久化走「执行层先查错 + 单层只读审查」。
- 执行层先查错：随机不变量 Fuzz 与黑盒极端边界用例，先把隐藏竞态打穿，再让审查员看。
- 单层扁平只读审查，严禁派生孙代理；每条 `Blocker`/`Major` 必须带可运行复现或 `路径:行号` 实证。
- `Blocker` / `Major` / `Minor` 闭环，修复后只做一轮针对性复核。
- 每条规则自带反例：应该命中的 3 条与必须不命中的 3 条。
- 宣称修好之前要贴真实命令与输出；同一条错误两次修法仍失败时强制做最小只读探针。
- 影响面声明与五级证据。

技能全文不含个人路径、机器名或账号。旧的 `templates/AGENTS-review-template.md` 原样保留，习惯往工作区 `AGENTS.md` 贴规则的人可以继续用。

技能发现依赖宿主在安装时收集 bundle 的 `skills/` 目录。若装完在技能列表里没看到，重载一次插件即可；文件本身就在宿主要扫描的那一层目录里。

## 与邻居插件的差别

| 插件 | 侧重 | 与本插件的关系 |
|---|---|---|
| `dsh-agent-loop-guard` | 拦住原地重复的同一条工具调用 | 只做循环检测；没有定盘闸门，也没有阈值面板 |
| `dsh-plan-mode-plus` | 计划模式的界面与状态流转 | 做计划流程本身；本插件只要求「改代码前先定盘」 |
| `dsh-better-debug` | 调试会话与检视工具 | 调试辅助；本插件是节奏闸门，不是调试器 |

本插件除了 `submit_plan` 之外不新增任何计划、循环或调试工具，只做拦截与提醒。

## 到底拦什么

| 闸门 | 触发条件 | 触发次数 |
|---|---|---|
| A | 代码文件（`.py/.js/.ts/.ps1/.sh/...`）在从未调用 `submit_plan` 前就被写 | 每个状态一次 |
| B | 写入第 3 个不同的代码文件，且不在已记录的计划内 | 每个状态一次 |
| C | 同一代码文件在一个阶段内已改 `maxScriptWrites`（默认 4）次，期间没有跑通验证命令也没重新定盘 | 拦下一次写入 |

`submit_plan`、只读工具、非代码文件（`.json`、`.md` 等）、以及未注册的工具名永远放行。

闸门 C 由两种动作之一解除：跑通一条 shell 命令（`exit 0`），或重新调用 `submit_plan`。

## 只提醒、不拦截的情形

- 连续三次读同一文件，每次结果都小于 2500 字符。
- 一条命令失败后紧接着改写同一个文件（写-跑-修循环）。
- 一个阶段内第 4 次修改同一代码文件：软提醒，每个文件只发一次。
- 连续两次命令失败，且不属于环境噪音。

提醒以 user 消息形式落在 `additionalContexts`，`source.form = 'notice'`。它们只是建议，不拦任何调用。

## 安装

从本地路径（开发态）：

```yaml
# 写进 profile 的 cordis.patch.yml
- insert:
    - id: plan-and-pace-guard
      name: plan-and-pace-guard
      config:
        guidance: true
        sectionOrder: 95
```

或用插件管理器以 registry 包名、tarball、固定 commit 的 git 源安装。

包内声明了 `dsh.bundle.patch`，所以 `pluginManager.installBundle` 会把它当 bundle 处理。必须装进或链接进 profile，直接把目录拷到某处不算安装。

## 配置

全部字段可选，未知字段被忽略。

| 键 | 默认值 | 含义 |
|---|---|---|
| `guidance` | `true` | 是否注册静态节奏规范段 |
| `sectionOrder` | `95` | 该段的排序值 |
| `maxScriptWrites` | `4` | 闸门 C 阈值，第 N+1 次写入被拦 |
| `microReadWindow` | `2500` | 少于多少字符算「小口读」 |
| `microReadTimes` | `3` | 连续几次小口读后提醒 |
| `cmdFailureTimes` | `2` | 连续几次失败后提醒 |
| `cooldownSteps` | `3` | 发出提醒后保持安静的步数 |
| `gates.a` / `gates.b` / `gates.c` | `true` | 单独关掉某道闸门 |
| `toolsets.extraMutate` | `[]` | 额外视为「写文件」的工具名 |
| `toolsets.extraShell` | `[]` | 额外视为「执行命令」的工具名 |
| `toolsets.extraReadonly` | `[]` | 额外视为「只读」的工具名 |
| `envNoisePatterns` | `[]` | 替换内置环境噪音正则；留空用默认值 |

工具分类是最容易碎的一环：宿主会在版本间增删改名工具。请在这里补名字，不要 fork 插件。

## 分层

```
index.js            入口：只有 name / inject / apply
host/adapter.js     唯一接触 ctx 的文件
host/caps.js        只探测存在性与形状，不探测行为
host/store.js       config.json 读写，原子替换
core/               纯状态机，零 ctx 引用
schema/             工具参数与输出契约
client/index.js     零构建设置面板（宿主 react + CSS 变量）
skills/             内置技能，安装时由宿主收集
```

宿主升级打碎东西时，故障应当只需改 `host/adapter.js` 就能修好。`core/` 不 import 任何宿主模块。

adapter 里每一处注册都包在 `try/catch` 中。工具注册被拒、提示词段重名，只会让插件降级到部分能力并打一行日志，绝不中断宿主启动。

## 测试

```bash
# 单元行为，32 项，无需宿主
node selftest.mjs

# 用随装运行时的真 cordis Context + 兄弟插件 mock 服务
$env:ELECTRON_RUN_AS_NODE='1'
& '<安装目录>/DeepSeek Harness.exe' loadertest.mjs

# 15 条契约断言金丝雀，5 秒硬预算
& '<安装目录>/DeepSeek Harness.exe' test/canary.mjs
```

`selftest.mjs` 打印 `ALL PASS`，`loadertest.mjs` 打印 `LOADER PASS`，`test/canary.mjs` 打印 `CANARY PASS` 并写出 `canary-report.json`。

### 金丝雀证明不了什么

金丝雀对接的是 mock 服务。它证明的是契约形状没挪位置：`register` 仍然要求 `output { schema, render }`，`guard` 仍是同步的，`section` 仍要求有限数 order，`post-execute` 仍返回 `additionalContexts`，按 agent 的状态仍能跨调用留存。

它**不证明**闸门真的拦住了模型。那需要一次真实会话：

1. 开一个会话，直接 `edit` 一个 `.py` 文件而不调用 `submit_plan`。应被拦一次，报文里点名 `submit_plan`。
2. 不跑验证命令，连续改同一个文件五次。第 4 次应收到软提醒，第 5 次应被硬拦。

升级宿主后先跑金丝雀，再开 DSH。报红的断言 id 指向哪个契约挪了位；上游设计笔记里有 id 到 `host/adapter.js` 某几行的对照表。

## 兼容性

`engines.dsh` 为 `>=0.2.2-rc.5 <0.3.0`。这个区间是唯一的兼容判据；只要 `engines.dsh` 存在，`peerDependencies` 全部失效，因此没有声明任何 peer。

已在运行时 0.2.2-rc.5 上验证。`<0.3.0` 的上界是刻意的：pre-1.0 的宿主，一次 minor 升级已经打碎过已声明的契约。

## 排障

日志里出现 `[plan-and-pace-guard] degraded capabilities: ...`，说明加载时缺这些宿主 API。插件用剩下的能力继续工作。若清单里是全部项，先确认 profile 真的提供了 `tools` 与 `systemPrompt`。

出现 `webServer.register missing; settings panel falls back to in-memory only`，说明宿主没有 HTTP 路由服务，面板只能看不能改。闸门仍按 `cordis.patch.yml` 与默认值工作。

出现 `config.json 解析失败，忽略`，说明磁盘上的配置文件不是合法 JSON。插件会丢弃它并用 yml 与默认值跑；删掉该文件，从面板保存一次即可重写。

保存后提示「没能落盘」（响应里 `persisted: false`），说明数据目录建不出来或写不进去。新值已在内存生效，重启会回到文件里的旧值，先修目录权限。

出现 `prompt section "plan-and-pace-guard" is already registered`，说明同一作用域里加载了第二份本插件，删掉一份。

装完在技能列表里看不到 `rigorous-review`：重载一次插件，让宿主重新收集 bundle 的 `skills/` 目录；只在安装时扫描的宿主则重装一次 bundle。

该拦的会话里闸门一次都没响：先看在你的宿主构建里有没有 `tools.guard`。没有时插件退到 `tools/pre-execute`；两者都没有则闸门关闭，并打一行 warning 说明。

## 许可证

MIT，见 `LICENSE`。
