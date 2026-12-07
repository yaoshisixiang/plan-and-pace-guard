/**
 * plan-and-pace-guard 设置面板（PPG-01 复古航天工程档案界面 · 零构建版）。
 *
 * 设计约束：
 *   1. 不引入任何第三方依赖：只用宿主提供的 `react`（可选 `react-dom` 用于 Portal），手写 React.createElement。
 *   2. 不做打包：文件本身就是宿主 `window.__ModuleLoader__` 能直接吃的 UMD 形状，
 *      `npm pack` / GitHub Release 的 .tgz 里原样可跑。
 *   3. 只在设置页的 `plugins.bundle.config` 槽位注册一张卡，key 必须等于包名，
 *      并在 `conversation.input.left` 注册紧凑三档胶囊。
 *   4. 所有取值范围内提示与服务端 `CONFIG_LIMITS` 一致，前端先拦一层，
 *      真正的权威校验在服务端 PUT 接口。
 *
 * 视觉体系：双基底工程档案（Paper #F7F7E6 / Ink #181818），一色一职，正交无圆角容器，
 * 自动跟随宿主 `body[data-ds-dark-theme]` 并支持用户手动切换「跟随 / 纸面 / 墨底」。
 */

/* eslint-disable no-undef */
;(function clientModule() {
  'use strict'

const PLUGIN_ID = 'plan-and-pace-guard'
const CONFIG_PATH = `/api/${PLUGIN_ID}/config`
const VERSION_PATH = `/api/${PLUGIN_ID}/version`
const UPDATE_PATH = `/api/${PLUGIN_ID}/version/update`
const FETCH_TIMEOUT_MS = 15000
const UPDATE_TIMEOUT_MS = 60000

const CONFIG_CHANGED_EVENT = 'plan-and-pace-guard:config-changed'
const SURFACE_STORAGE_KEY = 'ppg:surface'
const SURFACE_CHANGED_EVENT = 'plan-and-pace-guard:surface-changed'
const STYLE_ELEMENT_ID = 'ppg-ui-styles'
const CAPSULE_SFX_STORAGE_KEY = 'ppg:capsule-sfx'
const CAPSULE_COMMIT_DEBOUNCE_MS = 180
const CAPSULE_COMBO_RESET_MS = 1500
const CAPSULE_VIGNETTE_MS = 2350
const CAPSULE_VIGNETTE_LIFT_PX = 66
const CAPSULE_PENTATONIC_RATIOS = [1, 1.122, 1.26, 1.498, 1.682, 2]

const PROFILE_STOPS = [
  {
    id: 'light',
    code: '01',
    enTag: 'FAST',
    label: '轻量',
    fullTitle: '轻量 · 快车道',
    tagline: '直奔最小修复，关闭起手定盘与重装拦截。',
    icon: 'bolt',
    accent: 'teal',
  },
  {
    id: 'standard',
    code: '02',
    enTag: 'CRUISE',
    label: '标准',
    fullTitle: '标准 · 巡航档',
    tagline: '平衡计划、执行与验证节拍，日常开发主力档。',
    icon: 'compass',
    accent: 'archive',
  },
  {
    id: 'strict',
    code: '03',
    enTag: 'ESCORT',
    label: '严格',
    fullTitle: '严格 · 重装护航',
    tagline: '全闸门守卫加高阶对抗审查，适合关键重构。',
    icon: 'shield',
    accent: 'warning',
  },
]

const GATE_DEFS = [
  {
    key: 'a',
    letter: 'A',
    code: 'GATE-A',
    title: '起手定盘',
    hint: '写改前先提交 submit_plan 定盘，轻量档可关闭以直奔修复。',
  },
  {
    key: 'b',
    letter: 'B',
    code: 'GATE-B',
    title: '计划外第 3 脚本拦截',
    hint: '未纳入计划而连续新建第 3 个脚本时拦截提醒收敛。',
  },
  {
    key: 'c',
    letter: 'C',
    code: 'GATE-C',
    title: '连续盲改同一文件硬拦',
    hint: '同一阶段对同文件连续写改达到阈值后触发硬拦。',
  },
  {
    key: 'd',
    letter: 'D',
    code: 'GATE-D',
    title: '拦截 Temp 临时脚本',
    hint: '禁止把临时验证脚本落盘到 Temp/tmp 目录。',
  },
  {
    key: 'e',
    letter: 'E',
    code: 'GATE-E',
    title: '改码后验证循环熔断',
    hint: '改码后连续验证命令超限即触发熔断，避免重复跑测死循环。',
  },
]

const GUIDANCE_MODE_OPTIONS = [
  { value: 'fast', shortLabel: '快速', label: '快速（轻量快车道）' },
  { value: 'standard', shortLabel: '标准', label: '标准（平衡节奏）' },
  { value: 'rigorous', shortLabel: '严格', label: '严格（完整边界）' },
]

const FORCE_PLAN_MODE_OPTIONS = [
  { value: 'off', label: 'off（关闭强制计划）' },
  { value: 'after-read', label: 'after-read（先读后定盘）' },
  { value: 'first-step', label: 'first-step（首步定盘）' },
]

const FORCE_PLAN_EFFORT_OPTIONS = [
  { value: 'keep', label: 'keep（继承原挡位，保缓存）' },
  { value: 'low', label: 'low（降档省思考）' },
]

const REVIEW_TIER_OPTIONS = [
  { value: 'L1', label: 'L1 快速自查' },
  { value: 'L2', label: 'L2 中档证伪' },
  { value: 'L3', label: 'L3 严格对抗' },
]

const SURFACE_MODES = [
  { id: 'auto', label: '跟随' },
  { id: 'paper', label: '纸面' },
  { id: 'ink', label: '墨底' },
]

const DOT_MATRIX_PATTERNS = {
  synced: [1, 0, 1, 1, 0, 1, 0, 1, 1, 0, 1, 0],
  dirty: [1, 1, 0, 1, 1, 0, 0, 1, 1, 0, 1, 1],
  busy: [1, 1, 1, 0, 1, 0, 0, 1, 0, 1, 1, 1],
  error: [1, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 1],
}

const DOSSIER_CSS = `
.ppg-root {
  --ppg-font-ui: "Bahnschrift", "DIN Alternate", "Space Grotesk", "Noto Sans SC", "Microsoft YaHei UI", sans-serif;
  --ppg-font-mono: ui-monospace, "Cascadia Mono", "JetBrains Mono", Consolas, monospace;
  --ppg-band-teal: #8ACEBD;
  --ppg-band-amber: #F2A834;
  --ppg-band-red: #A12525;
  --ppg-teal: #8ACEBD;
  --ppg-accent-archive: #D3703E;
  --ppg-accent-readout: #FAA52E;
  --ppg-accent-warning: #A12525;

  position: relative;
  display: flex;
  flex-direction: column;
  gap: 16px;
  padding: 0 0 14px;
  border: 1px solid var(--ppg-rule);
  border-radius: 0;
  background: var(--ppg-paper);
  color: var(--ppg-ink);
  font-family: var(--ppg-font-ui);
  font-size: 13px;
  line-height: 1.55;
  font-variant-numeric: tabular-nums;
  isolation: isolate;
}
.ppg-root[data-ppg-surface="paper"] {
  color-scheme: light;
  --ppg-paper: #F7F7E6;
  --ppg-header: #EAE2D1;
  --ppg-panel: #EDEBE4;
  --ppg-field: #E7E3D9;
  --ppg-ink: #181818;
  --ppg-ink-deep: #080A08;
  --ppg-muted: #55534C;
  --ppg-rule: #AAA59A;
  --ppg-teal-text: #1B6B5A;
  --ppg-readout-text: #8F5200;
  --ppg-warning-text: #A12525;
  --ppg-grain-alpha: 0.045;
}
.ppg-root[data-ppg-surface="ink"] {
  color-scheme: dark;
  --ppg-paper: #181818;
  --ppg-header: #101010;
  --ppg-panel: #202A2F;
  --ppg-field: #2A363B;
  --ppg-ink: #F7F7E6;
  --ppg-ink-deep: #FFFFFF;
  --ppg-muted: #A6B0B1;
  --ppg-rule: #536166;
  --ppg-teal-text: #8ACEBD;
  --ppg-readout-text: #FAA52E;
  --ppg-warning-text: #E05C5C;
  --ppg-grain-alpha: 0.03;
}
.ppg-root::before {
  content: "";
  position: absolute;
  inset: 0;
  pointer-events: none;
  z-index: 0;
  opacity: var(--ppg-grain-alpha, 0.04);
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='120' height='120'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.88' numOctaves='2' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='120' height='120' filter='url(%23n)' opacity='1'/%3E%3C/svg%3E");
}
.ppg-root > * {
  position: relative;
  z-index: 1;
}
.ppg-root *,
.ppg-root *::before,
.ppg-root *::after {
  box-sizing: border-box;
}
.ppg-frame-band {
  display: grid;
  grid-template-columns: 33fr 34fr 33fr;
  height: 6px;
  width: 100%;
  border-bottom: 1px solid var(--ppg-rule);
  transform-origin: left center;
}
.ppg-band-seg-1 { background: var(--ppg-band-teal); }
.ppg-band-seg-2 { background: var(--ppg-band-amber); }
.ppg-band-seg-3 { background: var(--ppg-band-red); }

.ppg-masthead {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px 20px 14px;
  background-color: var(--ppg-header);
  border-bottom: 1px solid var(--ppg-rule);
  overflow: hidden;
}
.ppg-masthead::before {
  content: "";
  position: absolute;
  inset: 0;
  pointer-events: none;
  opacity: 0.35;
  background-image:
    radial-gradient(circle at 1px 1px, var(--ppg-rule) 1px, transparent 0),
    linear-gradient(to right, transparent 63px, var(--ppg-rule) 64px),
    linear-gradient(to bottom, transparent 63px, var(--ppg-rule) 64px);
  background-size: 16px 16px, 64px 64px, 64px 64px;
  background-position: 0 0, 0 0, 0 0;
}
.ppg-masthead > * {
  position: relative;
  z-index: 1;
}
.ppg-corner-tl,
.ppg-corner-br {
  position: absolute;
  width: 10px;
  height: 10px;
  pointer-events: none;
  z-index: 2;
}
.ppg-corner-tl {
  top: 6px;
  left: 6px;
  border-top: 2px solid var(--ppg-ink);
  border-left: 2px solid var(--ppg-ink);
}
.ppg-corner-br {
  bottom: 6px;
  right: 6px;
  border-bottom: 2px solid var(--ppg-ink);
  border-right: 2px solid var(--ppg-ink);
}
.ppg-masthead-grid {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
}
.ppg-masthead-left {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  flex: 1 1 280px;
}
.ppg-kicker-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
}
.ppg-kicker {
  font-family: var(--ppg-font-mono);
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 1.4px;
  text-transform: uppercase;
  color: var(--ppg-muted);
}
.ppg-dot-screen {
  display: inline-grid;
  grid-template-columns: repeat(6, 6px);
  grid-template-rows: repeat(2, 6px);
  gap: 3px;
  padding: 3px 5px;
  border: 1px solid var(--ppg-rule);
  background: var(--ppg-paper);
}
.ppg-dot-cell {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--ppg-rule);
  opacity: 0.3;
}
.ppg-dot-cell-on {
  background: var(--ppg-ink);
  opacity: 1;
}
.ppg-title-row {
  display: flex;
  align-items: center;
  gap: 10px;
}
.ppg-title-tick {
  width: 3px;
  height: 24px;
  background: var(--ppg-ink);
  flex-shrink: 0;
}
.ppg-title {
  margin: 0;
  font-size: 22px;
  font-weight: 700;
  letter-spacing: 0.4px;
  line-height: 1.2;
  color: var(--ppg-ink-deep);
}
.ppg-subtitle {
  margin: 0;
  font-size: 12px;
  color: var(--ppg-muted);
  max-width: 620px;
}
.ppg-masthead-right {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 8px;
}
.ppg-readout-cluster {
  display: flex;
  align-items: baseline;
  gap: 12px;
  padding: 6px 10px;
  border: 1px solid var(--ppg-rule);
  background: var(--ppg-paper);
}
.ppg-readout-block {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 1px;
}
.ppg-readout-label {
  font-family: var(--ppg-font-mono);
  font-size: 10px;
  letter-spacing: 1px;
  text-transform: uppercase;
  color: var(--ppg-muted);
}
.ppg-fraction {
  display: inline-flex;
  align-items: baseline;
  gap: 3px;
  font-family: var(--ppg-font-mono);
  font-variant-numeric: tabular-nums;
  line-height: 1;
}
.ppg-fraction-num {
  font-size: 28px;
  font-weight: 700;
  color: var(--ppg-ink-deep);
}
.ppg-fraction-den {
  font-size: 13px;
  font-weight: 600;
  color: var(--ppg-muted);
}
.ppg-surface-switch {
  display: inline-flex;
  border: 1px solid var(--ppg-rule);
  background: var(--ppg-paper);
}
.ppg-surface-btn {
  appearance: none;
  border: none;
  border-right: 1px solid var(--ppg-rule);
  border-radius: 0;
  background: transparent;
  color: var(--ppg-muted);
  padding: 4px 9px;
  font-family: var(--ppg-font-mono);
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
}
.ppg-surface-btn:last-child {
  border-right: none;
}
.ppg-surface-btn:hover {
  color: var(--ppg-ink-deep);
  background: var(--ppg-field);
}
.ppg-surface-btn[aria-pressed="true"] {
  background: var(--ppg-ink);
  color: var(--ppg-paper);
}
.ppg-surface-btn:focus-visible {
  outline: 2px solid var(--ppg-accent-archive);
  outline-offset: -2px;
}

.ppg-version-rail {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding-top: 10px;
  border-top: 1px solid var(--ppg-rule);
}
.ppg-version-info {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.ppg-tag {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 7px;
  border: 1px solid var(--ppg-rule);
  border-radius: 0;
  background: var(--ppg-paper);
  font-family: var(--ppg-font-mono);
  font-size: 11px;
  font-weight: 600;
  color: var(--ppg-ink);
}
.ppg-tag-teal {
  border-color: var(--ppg-teal-text);
  color: var(--ppg-teal-text);
}
.ppg-tag-readout {
  border-color: var(--ppg-readout-text);
  color: var(--ppg-readout-text);
}
.ppg-tag-warn {
  border-color: var(--ppg-warning-text);
  color: var(--ppg-warning-text);
}
.ppg-version-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.ppg-section {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 0 20px;
}
.ppg-section-head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  padding-bottom: 6px;
  border-bottom: 1px solid var(--ppg-rule);
}
.ppg-section-title {
  margin: 0;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-family: var(--ppg-font-mono);
  font-size: 12px;
  font-weight: 700;
  letter-spacing: 0.8px;
  text-transform: uppercase;
  color: var(--ppg-ink-deep);
}
.ppg-section-note {
  font-size: 11px;
  color: var(--ppg-muted);
}
.ppg-tier-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  border: 1px solid var(--ppg-rule);
  background: var(--ppg-panel);
}
@media (max-width: 720px) {
  .ppg-tier-grid {
    grid-template-columns: 1fr;
  }
}
.ppg-tier-card {
  position: relative;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  border-right: 1px solid var(--ppg-rule);
  background: var(--ppg-panel);
}
.ppg-tier-card:last-child {
  border-right: none;
}
@media (max-width: 720px) {
  .ppg-tier-card {
    border-right: none;
    border-bottom: 1px solid var(--ppg-rule);
  }
  .ppg-tier-card:last-child {
    border-bottom: none;
  }
}
.ppg-tier-card[data-editing="true"] {
  background: var(--ppg-field);
}
.ppg-tier-tick {
  position: absolute;
  top: 12px;
  left: 0;
  width: 2px;
  height: 12px;
  background: var(--ppg-rule);
  pointer-events: none;
}
.ppg-tier-card:hover .ppg-tier-tick {
  height: 24px;
  background: var(--ppg-ink);
}
.ppg-tier-card[data-editing="true"] .ppg-tier-tick,
.ppg-tier-card[data-active="true"] .ppg-tier-tick {
  height: 33px;
  background: var(--ppg-accent-archive);
}
.ppg-tier-select {
  appearance: none;
  border: none;
  border-radius: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  padding: 12px 14px 10px 14px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: 100%;
  flex: 1 1 auto;
  cursor: pointer;
}
.ppg-tier-select:focus-visible {
  outline: 2px solid var(--ppg-accent-archive);
  outline-offset: -2px;
}
.ppg-tier-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.ppg-tier-code {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-family: var(--ppg-font-mono);
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 1px;
  color: var(--ppg-muted);
}
.ppg-tier-name {
  font-size: 14px;
  font-weight: 700;
  color: var(--ppg-ink-deep);
}
.ppg-tier-desc {
  font-size: 11px;
  color: var(--ppg-muted);
  line-height: 1.45;
  min-height: 32px;
}
.ppg-tier-telemetry {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-top: 4px;
}
.ppg-cell-strip {
  display: inline-flex;
  align-items: center;
  gap: 3px;
}
.ppg-cell-sq {
  width: 8px;
  height: 8px;
  border: 1px solid var(--ppg-rule);
  background: transparent;
}
.ppg-cell-sq-on {
  background: var(--ppg-ink);
  border-color: var(--ppg-ink);
}
.ppg-tier-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 14px;
  border-top: 1px solid var(--ppg-rule);
  background: var(--ppg-paper);
}
.ppg-tier-status {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-family: var(--ppg-font-mono);
  font-size: 11px;
  font-weight: 700;
  color: var(--ppg-teal-text);
}
.ppg-square-mark {
  display: inline-block;
  width: 5px;
  height: 5px;
  background: currentColor;
  flex-shrink: 0;
}
.ppg-panel-box {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px;
  border: 1px solid var(--ppg-rule);
  background: var(--ppg-panel);
}
.ppg-panel-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--ppg-rule);
}
.ppg-panel-bar-title {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-weight: 700;
  font-size: 14px;
  color: var(--ppg-ink-deep);
}
.ppg-gates-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  border: 1px solid var(--ppg-rule);
  background: var(--ppg-paper);
}
@media (max-width: 680px) {
  .ppg-gates-grid {
    grid-template-columns: 1fr;
  }
}
.ppg-gate-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--ppg-rule);
  border-right: 1px solid var(--ppg-rule);
}
.ppg-gate-row:nth-child(even) {
  border-right: none;
}
.ppg-gate-row:last-child {
  border-bottom: none;
}
@media (max-width: 680px) {
  .ppg-gate-row {
    border-right: none;
  }
}
.ppg-gate-meta {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}
.ppg-gate-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 700;
  color: var(--ppg-ink-deep);
  cursor: pointer;
}
.ppg-gate-code {
  font-family: var(--ppg-font-mono);
  font-size: 10px;
  padding: 1px 5px;
  border: 1px solid var(--ppg-rule);
  color: var(--ppg-muted);
}
.ppg-gate-code-on {
  border-color: var(--ppg-teal-text);
  color: var(--ppg-teal-text);
}
.ppg-switch {
  appearance: none;
  -webkit-appearance: none;
  position: relative;
  flex-shrink: 0;
  width: 38px;
  height: 20px;
  margin: 0;
  border: 1px solid var(--ppg-rule);
  border-radius: 0;
  background: var(--ppg-field);
  cursor: pointer;
}
.ppg-switch::before {
  content: "";
  position: absolute;
  top: 2px;
  left: 2px;
  width: 14px;
  height: 14px;
  background: var(--ppg-muted);
}
.ppg-switch:checked {
  border-color: var(--ppg-ink);
  background: var(--ppg-ink);
}
.ppg-switch:checked::before {
  transform: translateX(18px);
  background: var(--ppg-teal);
}
.ppg-switch:focus-visible {
  outline: 2px solid var(--ppg-accent-archive);
  outline-offset: 2px;
}

.ppg-form-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}
@media (max-width: 680px) {
  .ppg-form-grid {
    grid-template-columns: 1fr;
  }
}
.ppg-field-row {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 10px 12px;
  border: 1px solid var(--ppg-rule);
  background: var(--ppg-paper);
}
.ppg-field-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.ppg-field-label {
  font-size: 12px;
  font-weight: 700;
  color: var(--ppg-ink-deep);
}
.ppg-hint {
  font-size: 11px;
  color: var(--ppg-muted);
  line-height: 1.45;
}
.ppg-stepper {
  display: inline-flex;
  align-items: stretch;
  width: fit-content;
  border-bottom: 1px solid var(--ppg-rule);
  background: var(--ppg-field);
}
.ppg-stepper:focus-within {
  border-bottom: 2px solid var(--ppg-ink);
}
.ppg-stepper-invalid {
  border-bottom: 2px solid var(--ppg-warning-text);
}
.ppg-stepper-btn {
  appearance: none;
  border: none;
  border-radius: 0;
  width: 28px;
  height: 28px;
  background: transparent;
  color: var(--ppg-ink);
  font-family: var(--ppg-font-mono);
  font-size: 14px;
  font-weight: 700;
  cursor: pointer;
}
.ppg-stepper-btn:hover:not(:disabled) {
  background: var(--ppg-header);
}
.ppg-stepper-btn:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}
.ppg-stepper-btn:focus-visible {
  outline: 2px solid var(--ppg-accent-archive);
  outline-offset: -2px;
}
.ppg-stepper-input {
  width: 68px;
  height: 28px;
  border: none;
  border-left: 1px solid var(--ppg-rule);
  border-right: 1px solid var(--ppg-rule);
  border-radius: 0;
  background: transparent;
  color: var(--ppg-ink-deep);
  text-align: center;
  font-family: var(--ppg-font-mono);
  font-size: 13px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}
.ppg-stepper-input:focus-visible {
  outline: 2px solid var(--ppg-accent-archive);
  outline-offset: -2px;
}
.ppg-field-err {
  font-size: 11px;
  font-weight: 600;
  color: var(--ppg-warning-text);
}
.ppg-seg-group {
  display: inline-flex;
  flex-wrap: wrap;
  border: 1px solid var(--ppg-rule);
  background: var(--ppg-field);
  width: fit-content;
}
.ppg-seg-btn {
  appearance: none;
  border: none;
  border-right: 1px solid var(--ppg-rule);
  border-radius: 0;
  background: transparent;
  color: var(--ppg-muted);
  padding: 5px 10px;
  font-family: var(--ppg-font-ui);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}
.ppg-seg-btn:last-child {
  border-right: none;
}
.ppg-seg-btn:hover {
  color: var(--ppg-ink-deep);
  background: var(--ppg-header);
}
.ppg-seg-btn[aria-pressed="true"] {
  background: var(--ppg-ink);
  color: var(--ppg-paper);
}
.ppg-seg-btn:focus-visible {
  outline: 2px solid var(--ppg-accent-archive);
  outline-offset: -2px;
}
.ppg-select,
.ppg-textarea {
  width: 100%;
  border: none;
  border-bottom: 1px solid var(--ppg-rule);
  border-radius: 0;
  background: var(--ppg-field);
  color: var(--ppg-ink-deep);
  padding: 6px 8px;
  font-family: var(--ppg-font-mono);
  font-size: 12px;
}
.ppg-select:focus-visible,
.ppg-textarea:focus-visible {
  outline: 2px solid var(--ppg-accent-archive);
  outline-offset: -2px;
  border-bottom-color: var(--ppg-ink);
}
.ppg-textarea {
  resize: vertical;
  min-height: 66px;
  line-height: 1.45;
}
.ppg-telemetry-strip {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  border: 1px solid var(--ppg-rule);
  background: var(--ppg-paper);
}
@media (max-width: 640px) {
  .ppg-telemetry-strip {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
.ppg-telemetry-cell {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 8px 10px;
  border-right: 1px solid var(--ppg-rule);
}
.ppg-telemetry-cell:last-child {
  border-right: none;
}
.ppg-telemetry-val {
  font-family: var(--ppg-font-mono);
  font-size: 18px;
  font-weight: 700;
  color: var(--ppg-readout-text);
  font-variant-numeric: tabular-nums;
}
.ppg-details {
  border: 1px solid var(--ppg-rule);
  background: var(--ppg-panel);
}
.ppg-summary {
  list-style: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 14px;
  cursor: pointer;
  user-select: none;
  font-family: var(--ppg-font-mono);
  font-size: 12px;
  font-weight: 700;
  color: var(--ppg-ink-deep);
}
.ppg-summary::-webkit-details-marker {
  display: none;
}
.ppg-summary:hover {
  background: var(--ppg-field);
}
.ppg-summary:focus-visible {
  outline: 2px solid var(--ppg-accent-archive);
  outline-offset: -2px;
}
.ppg-details[open] > .ppg-summary {
  border-bottom: 1px solid var(--ppg-rule);
  background: var(--ppg-header);
}
.ppg-details-body {
  padding: 14px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.ppg-chevron {
  display: inline-flex;
  align-items: center;
}
.ppg-details[open] .ppg-chevron {
  transform: rotate(90deg);
}
.ppg-pre {
  margin: 0;
  padding: 10px;
  border: 1px solid var(--ppg-rule);
  background: var(--ppg-paper);
  color: var(--ppg-ink);
  font-family: var(--ppg-font-mono);
  font-size: 11px;
  line-height: 1.45;
  overflow-x: auto;
  white-space: pre-wrap;
  word-break: break-word;
}
.ppg-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 6px 12px;
  min-height: 30px;
  border: none;
  border-bottom: 1px solid var(--ppg-ink);
  border-radius: 0;
  background: var(--ppg-field);
  color: var(--ppg-ink-deep);
  font-family: var(--ppg-font-ui);
  font-size: 12px;
  font-weight: 700;
  cursor: pointer;
}
.ppg-btn:hover:not(:disabled) {
  background: var(--ppg-header);
}
.ppg-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.ppg-btn:focus-visible {
  outline: 2px solid var(--ppg-accent-archive);
  outline-offset: 2px;
}
.ppg-btn-solid {
  border: none;
  background: var(--ppg-ink);
  color: var(--ppg-paper);
  padding: 7px 16px;
}
.ppg-btn-solid:hover:not(:disabled) {
  opacity: 0.88;
  background: var(--ppg-ink);
}
.ppg-sticky-bar {
  position: sticky;
  bottom: 0;
  z-index: 20;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin: 0 20px;
  padding: 10px 14px;
  border: 1px solid var(--ppg-rule);
  border-top: 2px solid var(--ppg-ink);
  background: var(--ppg-header);
}
.ppg-status-line {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1 1 240px;
  font-size: 12px;
  color: var(--ppg-ink);
}
.ppg-status-err {
  color: var(--ppg-warning-text);
  font-weight: 700;
}
.ppg-status-ok {
  color: var(--ppg-teal-text);
  font-weight: 700;
}
.ppg-status-warn {
  color: var(--ppg-readout-text);
  font-weight: 700;
}
.ppg-bar-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

/* —— 输入框左下角正交机械三档推杆胶囊（45° 倒角航天整流罩外壳） —— */
.ppg-capsule-wrap {
  --ppg-font-ui: "Bahnschrift", "DIN Alternate", "Space Grotesk", "Noto Sans SC", "Microsoft YaHei UI", sans-serif;
  --ppg-font-mono: ui-monospace, "Cascadia Mono", "JetBrains Mono", Consolas, monospace;
  box-sizing: border-box;
  position: relative;
  display: inline-flex;
  align-items: center;
  width: 196px;
  height: 34px;
  padding: 3px 10px;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: var(--ppg-ink);
  font-family: var(--ppg-font-mono);
  font-variant-numeric: tabular-nums;
  user-select: none;
  touch-action: pan-y;
  cursor: pointer;
  --ppg-mx: 50%;
}
.ppg-capsule-wrap *,
.ppg-capsule-wrap *::before,
.ppg-capsule-wrap *::after {
  box-sizing: border-box;
}
.ppg-capsule-bezel {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  pointer-events: none;
  z-index: 0;
  overflow: visible;
}
.ppg-bezel-hull {
  fill: var(--ppg-paper);
  stroke: var(--ppg-rule);
  stroke-width: 1.25;
  transition: stroke 140ms ease-out, fill 140ms ease-out;
}
.ppg-bezel-lug {
  fill: var(--ppg-header);
  stroke: var(--ppg-rule);
  stroke-width: 1;
  transition: stroke 140ms ease-out, fill 140ms ease-out;
}
.ppg-bezel-trim {
  stroke: var(--ppg-rule);
  stroke-width: 1;
  opacity: 0.55;
  fill: none;
}
.ppg-bezel-rivet {
  fill: var(--ppg-muted);
  transition: fill 160ms ease-out;
}
.ppg-capsule-wrap:hover .ppg-bezel-hull,
.ppg-capsule-wrap[data-pressed="true"] .ppg-bezel-hull {
  stroke: var(--ppg-ink);
}
.ppg-capsule-wrap[data-pressed="true"] .ppg-bezel-hull {
  fill: var(--ppg-header);
}
.ppg-capsule-wrap[data-dragging="true"] .ppg-bezel-hull {
  stroke: var(--ppg-accent-archive);
  stroke-width: 1.75;
}
.ppg-capsule-wrap[data-accent="teal"] .ppg-bezel-rivet {
  fill: var(--ppg-teal);
}
.ppg-capsule-wrap[data-accent="archive"] .ppg-bezel-rivet {
  fill: var(--ppg-accent-archive);
}
.ppg-capsule-wrap[data-accent="warning"] .ppg-bezel-rivet {
  fill: var(--ppg-accent-warning);
}
.ppg-capsule-wrap[data-ppg-surface="paper"] {
  color-scheme: light;
  --ppg-paper: #F7F7E6;
  --ppg-header: #EAE2D1;
  --ppg-panel: #EDEBE4;
  --ppg-ink: #181818;
  --ppg-muted: #55534C;
  --ppg-rule: #AAA59A;
  --ppg-teal: #8ACEBD;
  --ppg-teal-text: #1B6B5A;
  --ppg-accent-archive: #D3703E;
  --ppg-accent-readout: #FAA52E;
  --ppg-accent-warning: #A12525;
}
.ppg-capsule-wrap[data-ppg-surface="ink"] {
  color-scheme: dark;
  --ppg-paper: #181818;
  --ppg-header: #101010;
  --ppg-panel: #202A2F;
  --ppg-ink: #F7F7E6;
  --ppg-muted: #A6B0B1;
  --ppg-rule: #536166;
  --ppg-teal: #8ACEBD;
  --ppg-teal-text: #8ACEBD;
  --ppg-accent-archive: #D3703E;
  --ppg-accent-readout: #FAA52E;
  --ppg-accent-warning: #A12525;
}
.ppg-capsule-wrap:hover {
  border-color: var(--ppg-ink);
}
.ppg-capsule-wrap[data-pressed="true"] {
  border-color: var(--ppg-ink);
  background: var(--ppg-header);
}
.ppg-capsule-wrap[data-dragging="true"] {
  border-color: var(--ppg-accent-archive);
}
.ppg-capsule-wrap:focus-visible {
  outline: 2px solid var(--ppg-accent-archive);
  outline-offset: 2px;
}
.ppg-capsule-stage {
  position: relative;
  z-index: 1;
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  overflow: hidden;
  clip-path: polygon(6px 0, calc(100% - 6px) 0, 100% 6px, 100% calc(100% - 6px), calc(100% - 6px) 100%, 6px 100%, 0 calc(100% - 6px), 0 6px);
}
.ppg-capsule-reticle {
  position: absolute;
  top: 0;
  left: clamp(12px, var(--ppg-mx, 50%), calc(100% - 12px));
  width: 24px;
  height: 2px;
  background: var(--ppg-ink);
  opacity: 0;
  pointer-events: none;
  z-index: 4;
  transform: translateX(-50%);
  transition: opacity 140ms ease-out;
}
.ppg-capsule-wrap:hover .ppg-capsule-reticle,
.ppg-capsule-wrap[data-dragging="true"] .ppg-capsule-reticle {
  opacity: 0.72;
}
.ppg-capsule-rail {
  position: relative;
  display: grid;
  grid-template-columns: 33fr 34fr 33fr;
  height: 2px;
  width: 100%;
  flex-shrink: 0;
  z-index: 3;
}
.ppg-rail-seg {
  opacity: 0.25;
  transition: opacity 160ms ease-out;
}
.ppg-rail-seg-1 { background: #8ACEBD; }
.ppg-rail-seg-2 { background: #F2A834; }
.ppg-rail-seg-3 { background: #A12525; }
.ppg-rail-seg-active { opacity: 1; }
.ppg-capsule-track {
  position: relative;
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  flex: 1;
  width: 100%;
  align-items: center;
}
.ppg-capsule-thumb {
  position: absolute;
  top: 0;
  left: 0;
  width: 33.3333%;
  height: 100%;
  pointer-events: none;
  z-index: 1;
}
.ppg-capsule-thumb-inner {
  display: block;
  box-sizing: border-box;
  position: relative;
  width: 100%;
  height: 100%;
  background: var(--ppg-ink);
  background-image: repeating-linear-gradient(
    90deg,
    transparent 0,
    transparent 3px,
    rgba(128, 128, 128, 0.22) 3px,
    rgba(128, 128, 128, 0.22) 4px
  );
  border-top: 1px solid var(--ppg-rule);
  border-bottom: 2px solid var(--ppg-accent-archive);
  clip-path: polygon(4px 0, calc(100% - 4px) 0, 100% 4px, 100% calc(100% - 4px), calc(100% - 4px) 100%, 4px 100%, 0 calc(100% - 4px), 0 4px);
  transition: border-color 180ms ease-out;
}
.ppg-capsule-thumb[data-accent="teal"] .ppg-capsule-thumb-inner {
  border-bottom-color: var(--ppg-teal);
}
.ppg-capsule-thumb[data-accent="archive"] .ppg-capsule-thumb-inner {
  border-bottom-color: var(--ppg-accent-archive);
}
.ppg-capsule-thumb[data-accent="warning"] .ppg-capsule-thumb-inner {
  border-bottom-color: var(--ppg-accent-warning);
}
.ppg-capsule-wrap[data-dragging="true"] .ppg-capsule-thumb-inner {
  background: color-mix(in srgb, var(--ppg-accent-archive) 26%, var(--ppg-header));
  border: 1px solid var(--ppg-ink);
  outline: 1px solid var(--ppg-accent-readout);
  outline-offset: -1px;
}
.ppg-capsule-wrap[data-dragging="true"] .ppg-capsule-stop,
.ppg-capsule-wrap[data-dragging="true"] .ppg-capsule-stop-active {
  color: var(--ppg-ink);
}
.ppg-capsule-stop {
  position: relative;
  z-index: 2;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 3px;
  white-space: nowrap;
  font-size: 11px;
  font-weight: 700;
  line-height: 1;
  color: var(--ppg-muted);
  transition: color 140ms ease-out;
}
.ppg-capsule-stop-active {
  color: var(--ppg-paper);
}
.ppg-capsule-stop-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.ppg-capsule-fx-layer {
  position: absolute;
  inset: 0;
  pointer-events: none;
  z-index: 2;
}
.ppg-capsule-burst {
  position: absolute;
  inset: 0;
  pointer-events: none;
  z-index: 6;
}
.ppg-spark {
  position: absolute;
  top: 50%;
  width: 4px;
  height: 4px;
  opacity: 0;
  background: var(--ppg-accent-archive);
}
.ppg-spark-wide {
  width: 6px;
  height: 2px;
}
.ppg-spark[data-accent="teal"] { background: var(--ppg-teal); }
.ppg-spark[data-accent="archive"] { background: var(--ppg-accent-readout); }
.ppg-spark[data-accent="warning"] { background: var(--ppg-accent-warning); }

.ppg-cb-probe {
  position: fixed;
  left: 0;
  bottom: 0;
  width: 0;
  height: 0;
  visibility: hidden;
  pointer-events: none;
}
.ppg-capsule-vignette {
  position: fixed;
  z-index: 10002;
  pointer-events: none;
  width: 56px;
  height: 60px;
  margin-left: -28px;
  display: flex;
  align-items: flex-end;
  justify-content: center;
  opacity: 1;
}
.ppg-capsule-vignette[data-ppg-surface="paper"] {
  --ppg-paper: #F7F7E6;
  --ppg-header: #EAE2D1;
  --ppg-panel: #EDEBE4;
  --ppg-ink: #181818;
  --ppg-muted: #55534C;
  --ppg-rule: #AAA59A;
  --ppg-teal: #8ACEBD;
  --ppg-accent-archive: #D3703E;
  --ppg-accent-readout: #FAA52E;
  --ppg-accent-warning: #A12525;
}
.ppg-capsule-vignette[data-ppg-surface="ink"] {
  --ppg-paper: #181818;
  --ppg-header: #101010;
  --ppg-panel: #202A2F;
  --ppg-ink: #F7F7E6;
  --ppg-muted: #A6B0B1;
  --ppg-rule: #536166;
  --ppg-teal: #8ACEBD;
  --ppg-accent-archive: #E0824F;
  --ppg-accent-readout: #FAA52E;
  --ppg-accent-warning: #E05C5C;
}
.ppg-vignette-svg {
  width: 56px;
  height: 60px;
  overflow: visible;
}
@keyframes ppg-vig-fade-only {
  0% { opacity: 0; }
  12% { opacity: 1; }
  82% { opacity: 1; }
  100% { opacity: 0; }
}
@media (prefers-reduced-motion: reduce) {
  .ppg-capsule-vignette {
    animation: ppg-vig-fade-only 2300ms ease-out both;
  }
}

.ppg-capsule-pop {
  --ppg-font-ui: "Bahnschrift", "DIN Alternate", "Space Grotesk", "Noto Sans SC", "Microsoft YaHei UI", sans-serif;
  --ppg-font-mono: ui-monospace, "Cascadia Mono", "JetBrains Mono", Consolas, monospace;
  box-sizing: border-box;
  position: fixed;
  z-index: 9999;
  min-width: 268px;
  max-width: 316px;
  padding: 0 12px 10px;
  border: 1px solid var(--ppg-ink);
  border-radius: 0;
  background: var(--ppg-paper);
  color: var(--ppg-ink);
  font-family: var(--ppg-font-ui);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  display: flex;
  flex-direction: column;
  gap: 7px;
  transform-origin: bottom left;
}
.ppg-capsule-pop *,
.ppg-capsule-pop *::before,
.ppg-capsule-pop *::after {
  box-sizing: border-box;
}
.ppg-capsule-pop[data-ppg-surface="paper"] {
  color-scheme: light;
  --ppg-paper: #F7F7E6;
  --ppg-header: #EAE2D1;
  --ppg-panel: #EDEBE4;
  --ppg-ink: #181818;
  --ppg-muted: #55534C;
  --ppg-rule: #AAA59A;
  --ppg-teal: #8ACEBD;
  --ppg-teal-text: #1B6B5A;
  --ppg-accent-archive: #D3703E;
  --ppg-accent-readout: #FAA52E;
  --ppg-accent-warning: #A12525;
}
.ppg-capsule-pop[data-ppg-surface="ink"] {
  color-scheme: dark;
  --ppg-paper: #181818;
  --ppg-header: #101010;
  --ppg-panel: #202A2F;
  --ppg-ink: #F7F7E6;
  --ppg-muted: #A6B0B1;
  --ppg-rule: #536166;
  --ppg-teal: #8ACEBD;
  --ppg-teal-text: #8ACEBD;
  --ppg-accent-archive: #E0824F;
  --ppg-accent-readout: #FAA52E;
  --ppg-accent-warning: #E05C5C;
}
.ppg-pop-band {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  height: 3px;
  margin: 0 -12px 2px;
  background: var(--ppg-header);
}
.ppg-pop-band-seg { opacity: 0.25; }
.ppg-pop-band-seg-1 { background: #8ACEBD; }
.ppg-pop-band-seg-2 { background: #F2A834; }
.ppg-pop-band-seg-3 { background: #A12525; }
.ppg-pop-band-seg-on { opacity: 1; }
.ppg-pop-matrix {
  display: inline-flex;
  gap: 3px;
}
.ppg-pop-gate {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 17px;
  height: 17px;
  font-family: var(--ppg-font-mono);
  font-size: 10px;
  font-weight: 700;
  border: 1px solid var(--ppg-rule);
  color: var(--ppg-muted);
  background: transparent;
}
.ppg-pop-gate-on {
  border-color: var(--ppg-ink);
  background: var(--ppg-ink);
  color: var(--ppg-paper);
  border-bottom: 2px solid var(--ppg-accent-archive);
}
.ppg-pop-gate-on[data-accent="teal"] { border-bottom-color: var(--ppg-teal); }
.ppg-pop-gate-on[data-accent="warning"] { border-bottom-color: var(--ppg-accent-warning); }
.ppg-pop-meters {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-family: var(--ppg-font-mono);
  font-size: 10px;
  color: var(--ppg-muted);
}
.ppg-meter-row {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.ppg-meter-bars {
  display: inline-flex;
  gap: 2px;
}
.ppg-meter-pip {
  width: 4px;
  height: 8px;
  background: var(--ppg-rule);
  opacity: 0.35;
}
.ppg-meter-pip-on {
  background: var(--ppg-ink);
  opacity: 1;
}
.ppg-pop-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-top: 5px;
  border-top: 1px dashed var(--ppg-rule);
}
.ppg-combo-badge {
  font-family: var(--ppg-font-mono);
  font-size: 10px;
  font-weight: 700;
  color: var(--ppg-muted);
}
.ppg-combo-badge[data-combo-tier="detent"] { color: var(--ppg-teal-text); }
.ppg-combo-badge[data-combo-tier="resonance"] { color: var(--ppg-accent-archive); }
.ppg-combo-badge[data-combo-tier="orbit"] { color: var(--ppg-accent-warning); }
.ppg-pop-actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.ppg-help-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  padding: 0;
  border: 1px solid var(--ppg-rule);
  border-radius: 0;
  background: var(--ppg-header);
  color: var(--ppg-ink);
  font-family: var(--ppg-font-mono);
  font-size: 11px;
  font-weight: 700;
  line-height: 1;
  cursor: pointer;
  transition: border-color 140ms ease-out;
}
.ppg-help-btn:hover,
.ppg-help-btn[aria-expanded="true"] {
  border-color: var(--ppg-ink);
  border-bottom: 2px solid var(--ppg-accent-archive);
}
.ppg-help-btn:focus-visible {
  outline: 2px solid var(--ppg-accent-archive);
  outline-offset: 2px;
}
.ppg-help-sheet {
  margin-top: 2px;
  padding: 8px 9px;
  border: 1px solid var(--ppg-rule);
  border-left: 2px solid var(--ppg-accent-archive);
  background: var(--ppg-header);
  font-size: 11px;
  line-height: 1.5;
  color: var(--ppg-ink);
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.ppg-help-row {
  display: grid;
  grid-template-columns: 56px 1fr;
  gap: 6px;
  align-items: baseline;
}
.ppg-help-key {
  font-family: var(--ppg-font-mono);
  font-size: 10px;
  font-weight: 700;
  color: var(--ppg-ink);
}
.ppg-help-desc {
  color: var(--ppg-muted);
}
.ppg-sfx-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 6px;
  border: 1px solid var(--ppg-rule);
  border-radius: 0;
  background: var(--ppg-header);
  color: var(--ppg-ink);
  font-family: var(--ppg-font-mono);
  font-size: 10px;
  font-weight: 700;
  cursor: pointer;
}
.ppg-sfx-btn[aria-pressed="true"] {
  border-color: var(--ppg-ink);
}
.ppg-sfx-btn:focus-visible {
  outline: 2px solid var(--ppg-accent-archive);
  outline-offset: 2px;
}

@media (forced-colors: active) {
  .ppg-root,
  .ppg-panel-box,
  .ppg-masthead,
  .ppg-sticky-bar,
  .ppg-capsule-wrap,
  .ppg-capsule-pop,
  .ppg-sfx-btn,
  .ppg-help-btn,
  .ppg-help-sheet,
  .ppg-stepper,
  .ppg-stepper-input,
  .ppg-select,
  .ppg-textarea {
    background: Canvas;
    color: CanvasText;
    border-color: ButtonText;
  }
  .ppg-btn-solid,
  .ppg-seg-btn[aria-pressed="true"],
  .ppg-surface-btn[aria-pressed="true"],
  .ppg-capsule-thumb-inner,
  .ppg-pop-gate-on {
    background: Highlight;
    color: HighlightText;
  }
  .ppg-bezel-hull,
  .ppg-bezel-lug {
    fill: Canvas;
    stroke: ButtonText;
  }
  .ppg-bezel-rivet {
    fill: Highlight;
  }
}

@media (prefers-reduced-motion: no-preference) {
  @keyframes ppg-band-grow {
    from { transform: scaleX(0); }
    to { transform: scaleX(1); }
  }
  @keyframes ppg-reveal {
    from { opacity: 0; transform: translateY(4px); }
    to { opacity: 1; transform: translateY(0); }
  }
  @keyframes ppg-cap-recoil-left-0 {
    0% { transform: translateX(0); }
    35% { transform: translateX(-2px); }
    100% { transform: translateX(0); }
  }
  @keyframes ppg-cap-recoil-left-1 {
    0% { transform: translateX(0); }
    35% { transform: translateX(-2px); }
    100% { transform: translateX(0); }
  }
  @keyframes ppg-cap-recoil-right-0 {
    0% { transform: translateX(0); }
    35% { transform: translateX(2px); }
    100% { transform: translateX(0); }
  }
  @keyframes ppg-cap-recoil-right-1 {
    0% { transform: translateX(0); }
    35% { transform: translateX(2px); }
    100% { transform: translateX(0); }
  }
  @keyframes ppg-cap-recoil-tap-0 {
    0% { transform: scaleY(1); }
    40% { transform: scaleY(0.93); }
    100% { transform: scaleY(1); }
  }
  @keyframes ppg-cap-recoil-tap-1 {
    0% { transform: scaleY(1); }
    40% { transform: scaleY(0.93); }
    100% { transform: scaleY(1); }
  }
  @keyframes ppg-cap-recoil-clamp-0 {
    0% { transform: translate(0, 0); }
    25% { transform: translate(1.5px, 1px); }
    55% { transform: translate(-1.5px, -0.5px); }
    100% { transform: translate(0, 0); }
  }
  @keyframes ppg-cap-recoil-clamp-1 {
    0% { transform: translate(0, 0); }
    25% { transform: translate(1.5px, 1px); }
    55% { transform: translate(-1.5px, -0.5px); }
    100% { transform: translate(0, 0); }
  }
  @keyframes ppg-thumb-stretch-right-0 {
    0% { transform: scaleX(1); }
    32% { transform: scaleX(1.16) scaleY(0.94); }
    100% { transform: scaleX(1) scaleY(1); }
  }
  @keyframes ppg-thumb-stretch-right-1 {
    0% { transform: scaleX(1); }
    32% { transform: scaleX(1.16) scaleY(0.94); }
    100% { transform: scaleX(1) scaleY(1); }
  }
  @keyframes ppg-thumb-stretch-left-0 {
    0% { transform: scaleX(1); }
    32% { transform: scaleX(1.16) scaleY(0.94); }
    100% { transform: scaleX(1) scaleY(1); }
  }
  @keyframes ppg-thumb-stretch-left-1 {
    0% { transform: scaleX(1); }
    32% { transform: scaleX(1.16) scaleY(0.94); }
    100% { transform: scaleX(1) scaleY(1); }
  }
  @keyframes ppg-thumb-tap-pop-0 {
    0% { transform: scale(1); }
    35% { transform: scale(1.06, 0.9); }
    100% { transform: scale(1); }
  }
  @keyframes ppg-thumb-tap-pop-1 {
    0% { transform: scale(1); }
    35% { transform: scale(1.06, 0.9); }
    100% { transform: scale(1); }
  }
  @keyframes ppg-help-in {
    from { opacity: 0; transform: translateY(4px); }
    to { opacity: 1; transform: translateY(0); }
  }
  @keyframes ppg-slipstream-beam {
    0% { transform: translateX(-100%); opacity: 0; }
    25% { opacity: 0.9; }
    100% { transform: translateX(220%); opacity: 0; }
  }
  @keyframes ppg-reticle-in-l {
    0% { transform: translateX(-14px); opacity: 0; }
    40% { opacity: 1; }
    100% { transform: translateX(0); opacity: 0; }
  }
  @keyframes ppg-reticle-in-r {
    0% { transform: translateX(14px); opacity: 0; }
    40% { opacity: 1; }
    100% { transform: translateX(0); opacity: 0; }
  }
  @keyframes ppg-ring-pulse {
    0% { transform: scale(0.45); opacity: 0.95; }
    100% { transform: scale(1.55); opacity: 0; }
  }
  @keyframes ppg-hazard-sweep {
    0% { transform: translateX(-40%); opacity: 0.75; }
    100% { transform: translateX(40%); opacity: 0; }
  }
  @keyframes ppg-clamp-top {
    0% { transform: translateY(-8px); opacity: 0; }
    45% { transform: translateY(0); opacity: 1; }
    100% { transform: translateY(-2px); opacity: 0; }
  }
  @keyframes ppg-clamp-bot {
    0% { transform: translateY(8px); opacity: 0; }
    45% { transform: translateY(0); opacity: 1; }
    100% { transform: translateY(2px); opacity: 0; }
  }
  @keyframes ppg-spark-fly {
    0% { transform: translate(0, 0) rotate(0deg) scale(1); opacity: 1; }
    100% { transform: translate(var(--dx, 14px), var(--dy, -14px)) rotate(var(--rot, 90deg)) scale(0.2); opacity: 0; }
  }
  @keyframes ppg-rail-surge {
    0% { transform: translateX(-100%); opacity: 0.95; }
    100% { transform: translateX(260%); opacity: 0; }
  }
  @keyframes ppg-icon-bolt {
    0% { transform: skewX(0deg) scale(1); }
    35% { transform: skewX(-16deg) scale(1.22); }
    100% { transform: skewX(0deg) scale(1); }
  }
  @keyframes ppg-icon-compass {
    0% { transform: rotate(0deg) scale(1); }
    50% { transform: rotate(190deg) scale(1.15); }
    100% { transform: rotate(180deg) scale(1); }
  }
  @keyframes ppg-icon-shield {
    0% { transform: scale(1); }
    40% { transform: scale(1.25); }
    100% { transform: scale(1); }
  }
  @keyframes ppg-pop-scale {
    from { transform: translateY(6px) scale(0.92); }
    to { transform: translateY(0) scale(1); }
  }
  @keyframes ppg-pop-fade {
    from { opacity: 0; }
    to { opacity: 1; }
  }
  @keyframes ppg-gate-flip {
    0% { transform: scaleY(0.45); }
    100% { transform: scaleY(1); }
  }
  .ppg-frame-band {
    animation: ppg-band-grow 800ms cubic-bezier(.16, 1, .3, 1) both;
  }
  .ppg-reveal {
    animation: ppg-reveal 200ms cubic-bezier(.16, 1, .3, 1) both;
    animation-delay: calc(var(--ppg-i, 0) * 55ms);
  }
  .ppg-tier-tick {
    transition: height 200ms cubic-bezier(.16, 1, .3, 1), background-color 200ms cubic-bezier(.16, 1, .3, 1);
  }
  .ppg-switch::before {
    transition: transform 180ms cubic-bezier(.16, 1, .3, 1), background-color 180ms linear;
  }
  .ppg-chevron {
    transition: transform 200ms cubic-bezier(.65, 0, .35, 1);
  }
  .ppg-capsule-stage[data-recoil="left-0"] {
    animation: ppg-cap-recoil-left-0 200ms ease-out both;
  }
  .ppg-capsule-stage[data-recoil="left-1"] {
    animation: ppg-cap-recoil-left-1 200ms ease-out both;
  }
  .ppg-capsule-stage[data-recoil="right-0"] {
    animation: ppg-cap-recoil-right-0 200ms ease-out both;
  }
  .ppg-capsule-stage[data-recoil="right-1"] {
    animation: ppg-cap-recoil-right-1 200ms ease-out both;
  }
  .ppg-capsule-stage[data-recoil="tap-0"] {
    animation: ppg-cap-recoil-tap-0 180ms ease-out both;
  }
  .ppg-capsule-stage[data-recoil="tap-1"] {
    animation: ppg-cap-recoil-tap-1 180ms ease-out both;
  }
  .ppg-capsule-stage[data-recoil="clamp-0"] {
    animation: ppg-cap-recoil-clamp-0 240ms ease-out both;
  }
  .ppg-capsule-stage[data-recoil="clamp-1"] {
    animation: ppg-cap-recoil-clamp-1 240ms ease-out both;
  }
  .ppg-capsule-thumb {
    transition: transform 360ms cubic-bezier(.16, 1, .3, 1);
    transition-timing-function: linear(0, 0.25 12%, 0.88 28%, 1.09 44%, 0.97 62%, 1.02 78%, 1);
  }
  .ppg-capsule-stop-active {
    transition: color 120ms ease-out 70ms;
  }
  .ppg-capsule-wrap[data-dragging="true"] .ppg-capsule-thumb {
    transition: none;
  }
  .ppg-capsule-thumb-inner[data-dir="right-0"] {
    animation: ppg-thumb-stretch-right-0 220ms ease-out both;
  }
  .ppg-capsule-thumb-inner[data-dir="right-1"] {
    animation: ppg-thumb-stretch-right-1 220ms ease-out both;
  }
  .ppg-capsule-thumb-inner[data-dir="left-0"] {
    animation: ppg-thumb-stretch-left-0 220ms ease-out both;
  }
  .ppg-capsule-thumb-inner[data-dir="left-1"] {
    animation: ppg-thumb-stretch-left-1 220ms ease-out both;
  }
  .ppg-capsule-thumb-inner[data-dir="tap-0"] {
    animation: ppg-thumb-tap-pop-0 190ms ease-out both;
  }
  .ppg-capsule-thumb-inner[data-dir="tap-1"] {
    animation: ppg-thumb-tap-pop-1 190ms ease-out both;
  }
  .ppg-help-sheet {
    animation: ppg-help-in 160ms ease-out both;
  }
  .ppg-fx-slipstream {
    position: absolute;
    top: 0;
    left: 0;
    width: 48%;
    height: 100%;
    background: linear-gradient(90deg, transparent, rgba(138, 206, 189, 0.45), transparent);
    animation: ppg-slipstream-beam 360ms ease-out both;
  }
  .ppg-fx-reticle-l,
  .ppg-fx-reticle-r {
    position: absolute;
    top: 4px;
    bottom: 4px;
    width: 6px;
    border-top: 1.5px solid var(--ppg-accent-readout);
    border-bottom: 1.5px solid var(--ppg-accent-readout);
  }
  .ppg-fx-reticle-l {
    left: calc(33.3333% + 3px);
    border-left: 1.5px solid var(--ppg-accent-readout);
    animation: ppg-reticle-in-l 360ms ease-out both;
  }
  .ppg-fx-reticle-r {
    left: calc(66.6666% - 9px);
    border-right: 1.5px solid var(--ppg-accent-readout);
    animation: ppg-reticle-in-r 360ms ease-out both;
  }
  .ppg-fx-ring {
    position: absolute;
    top: 50%;
    left: 50%;
    width: 18px;
    height: 18px;
    margin: -9px 0 0 -9px;
    border: 1.5px solid var(--ppg-accent-readout);
    animation: ppg-ring-pulse 380ms ease-out both;
  }
  .ppg-fx-hazard {
    position: absolute;
    inset: 0;
    background: repeating-linear-gradient(
      -45deg,
      rgba(161, 37, 37, 0.28) 0,
      rgba(161, 37, 37, 0.28) 6px,
      transparent 6px,
      transparent 12px
    );
    animation: ppg-hazard-sweep 460ms ease-out both;
  }
  .ppg-fx-clamp-top,
  .ppg-fx-clamp-bot {
    position: absolute;
    left: 66.6666%;
    width: 33.3333%;
    height: 3px;
    background: var(--ppg-accent-warning);
  }
  .ppg-fx-clamp-top {
    top: 0;
    animation: ppg-clamp-top 320ms ease-out both;
  }
  .ppg-fx-clamp-bot {
    bottom: 0;
    animation: ppg-clamp-bot 320ms ease-out both;
  }
  .ppg-spark {
    animation: ppg-spark-fly 420ms cubic-bezier(.16, 1, .3, 1) both;
    animation-delay: var(--delay, 0ms);
  }
  .ppg-rail-surge-beam {
    position: absolute;
    top: 0;
    left: 0;
    width: 42%;
    height: 2px;
    background: linear-gradient(90deg, transparent, #8ACEBD, #F2A834, #A12525, transparent);
    pointer-events: none;
    animation: ppg-rail-surge 620ms ease-out both;
  }
  .ppg-capsule-stop-icon[data-fx-icon="bolt"] {
    animation: ppg-icon-bolt 280ms ease-out both;
  }
  .ppg-capsule-stop-icon[data-fx-icon="compass"] {
    animation: ppg-icon-compass 360ms ease-out both;
  }
  .ppg-capsule-stop-icon[data-fx-icon="shield"] {
    animation: ppg-icon-shield 300ms ease-out both;
  }
  .ppg-capsule-pop-enter {
    animation:
      ppg-pop-scale 260ms cubic-bezier(.16, 1, .3, 1) both,
      ppg-pop-fade 150ms ease-out both;
    animation-timing-function:
      linear(0, 0.38 14%, 1.07 42%, 0.98 66%, 1.01 84%, 1),
      ease-out;
  }
  .ppg-pop-gate-on {
    animation: ppg-gate-flip 180ms cubic-bezier(.16, 1, .3, 1) both;
    animation-delay: calc(var(--gate-i, 0) * 35ms);
  }
  .ppg-details {
    interpolate-size: allow-keywords;
  }
  .ppg-details::details-content {
    transition: opacity 200ms cubic-bezier(.65, 0, .35, 1), content-visibility 200ms allow-discrete;
  }
  @keyframes ppg-vig-balloon-float {
    0% { opacity: 0; transform: translateY(14px) scale(0.55) rotate(0deg); }
    16% { opacity: 1; transform: translateY(-4px) scale(1.03) rotate(-2deg); }
    38% { opacity: 1; transform: translateY(-12px) scale(1) rotate(-5deg); }
    62% { opacity: 1; transform: translateY(-8px) scale(1) rotate(4.5deg); }
    82% { opacity: 0.92; transform: translateY(-16px) scale(0.96) rotate(-3deg); }
    100% { opacity: 0; transform: translateY(-28px) scale(0.88) rotate(2deg); }
  }
  @keyframes ppg-vig-flame {
    0%, 100% { transform: scale(0.86); opacity: 0.75; }
    50% { transform: scale(1.18); opacity: 1; }
  }
  @keyframes ppg-vig-drift {
    0% { transform: translateX(-3px); opacity: 0.45; }
    50% { transform: translateX(3px); opacity: 0.95; }
    100% { transform: translateX(-1px); opacity: 0.25; }
  }
  @keyframes ppg-vig-sat-hover {
    0% { opacity: 0; transform: translateY(12px) scale(0.6); }
    16% { opacity: 1; transform: translateY(-6px) scale(1.02); }
    46% { opacity: 1; transform: translateY(-12px) scale(1); }
    78% { opacity: 0.95; transform: translateY(-8px) scale(1); }
    100% { opacity: 0; transform: translateY(-20px) scale(0.88); }
  }
  @keyframes ppg-vig-wing-l {
    0% { transform: scaleX(0.15); opacity: 0.4; }
    24% { transform: scaleX(1); opacity: 1; }
    82% { transform: scaleX(1); opacity: 1; }
    100% { transform: scaleX(0.35); opacity: 0.4; }
  }
  @keyframes ppg-vig-wing-r {
    0% { transform: scaleX(0.15); opacity: 0.4; }
    24% { transform: scaleX(1); opacity: 1; }
    82% { transform: scaleX(1); opacity: 1; }
    100% { transform: scaleX(0.35); opacity: 0.4; }
  }
  @keyframes ppg-vig-orbit-ring {
    0% { transform: rotate(0deg); }
    100% { transform: rotate(135deg); }
  }
  @keyframes ppg-vig-ping {
    0%, 20% { opacity: 0; transform: translateY(0) scale(0.75); }
    42% { opacity: 0.9; transform: translateY(2px) scale(0.95); }
    64% { opacity: 0; transform: translateY(5px) scale(1.1); }
    72% { opacity: 0; transform: translateY(0) scale(0.75); }
    86% { opacity: 0.85; transform: translateY(2px) scale(0.95); }
    100% { opacity: 0; transform: translateY(5px) scale(1.1); }
  }
  @keyframes ppg-vig-clamp-stage {
    0% { opacity: 0; transform: translateY(10px) scale(0.76); }
    16% { opacity: 1; transform: translateY(-8px) scale(1); }
    28% { opacity: 1; transform: translateY(-8px) scale(1.05); }
    38% { opacity: 1; transform: translateY(-8px) scale(1); }
    82% { opacity: 0.95; transform: translateY(-8px) scale(1); }
    100% { opacity: 0; transform: translateY(2px) scale(0.88); }
  }
  @keyframes ppg-vig-jaw-l {
    0% { transform: translateX(-9px); }
    26% { transform: translateX(0); }
    82% { transform: translateX(0); }
    100% { transform: translateX(-5px); }
  }
  @keyframes ppg-vig-jaw-r {
    0% { transform: translateX(9px); }
    26% { transform: translateX(0); }
    82% { transform: translateX(0); }
    100% { transform: translateX(5px); }
  }
  @keyframes ppg-vig-lock-ring {
    0%, 16% { transform: rotate(0deg); }
    32%, 82% { transform: rotate(45deg); }
    100% { transform: rotate(0deg); }
  }
  @keyframes ppg-vig-scan-bar {
    0%, 30% { opacity: 0; transform: translateY(-7px); }
    42% { opacity: 0.9; transform: translateY(-4px); }
    68% { opacity: 0.9; transform: translateY(7px); }
    80%, 100% { opacity: 0; transform: translateY(7px); }
  }
  .ppg-vignette-wrap-light {
    animation: ppg-vig-balloon-float 2300ms cubic-bezier(.16, 1, .3, 1) both;
  }
  .ppg-vig-flame {
    transform-origin: 28px 34px;
    animation: ppg-vig-flame 520ms ease-in-out 4;
  }
  .ppg-vig-drift {
    animation: ppg-vig-drift 1900ms ease-in-out both;
  }
  .ppg-vignette-wrap-standard {
    animation: ppg-vig-sat-hover 2300ms cubic-bezier(.16, 1, .3, 1) both;
  }
  .ppg-vig-wing-l {
    transform-origin: 20px 26px;
    animation: ppg-vig-wing-l 2200ms cubic-bezier(.16, 1, .3, 1) both;
  }
  .ppg-vig-wing-r {
    transform-origin: 36px 26px;
    animation: ppg-vig-wing-r 2200ms cubic-bezier(.16, 1, .3, 1) both;
  }
  .ppg-vig-orbit-ring {
    transform-origin: 28px 26px;
    animation: ppg-vig-orbit-ring 2300ms linear both;
  }
  .ppg-vig-ping {
    transform-origin: 28px 36px;
    animation: ppg-vig-ping 2200ms ease-out both;
  }
  .ppg-vignette-wrap-strict {
    animation: ppg-vig-clamp-stage 2300ms cubic-bezier(.16, 1, .3, 1) both;
  }
  .ppg-vig-jaw-l {
    animation: ppg-vig-jaw-l 2200ms cubic-bezier(.16, 1, .3, 1) both;
  }
  .ppg-vig-jaw-r {
    animation: ppg-vig-jaw-r 2200ms cubic-bezier(.16, 1, .3, 1) both;
  }
  .ppg-vig-lock-ring {
    transform-origin: 28px 28px;
    animation: ppg-vig-lock-ring 2200ms cubic-bezier(.16, 1, .3, 1) both;
  }
  .ppg-vig-scan-bar {
    animation: ppg-vig-scan-bar 2200ms ease-in-out both;
  }
}
`

let activeMountCount = 0

function injectStyles() {
  if (typeof document === 'undefined') return
  const existing = document.getElementById(STYLE_ELEMENT_ID)
  if (existing) {
    if (existing.textContent !== DOSSIER_CSS) existing.textContent = DOSSIER_CSS
    return
  }
  const parent = document.head || document.documentElement
  if (!parent) return
  const style = document.createElement('style')
  style.id = STYLE_ELEMENT_ID
  style.textContent = DOSSIER_CSS
  parent.appendChild(style)
}

function removeStylesIfUnused() {
  if (typeof document === 'undefined' || activeMountCount > 0) return
  try {
    const el = document.getElementById(STYLE_ELEMENT_ID)
    if (el && el.parentNode) el.parentNode.removeChild(el)
  } catch { /* noop */ }
}

/** 24-grid R1–R8 工程矢量图标（stroke=2, round, currentColor, 无底框）。 */
function Icon(React, name, size = 16) {
  const h = React.createElement
  const common = {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 2,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': 'true',
    style: { flexShrink: 0, display: 'inline-block', verticalAlign: 'middle' },
  }
  switch (name) {
    case 'bolt':
      return h('svg', common,
        h('path', { d: 'M13 3L5 14h6l-1 7 9-11h-6z' }),
        h('rect', { x: 17, y: 17, width: 3, height: 3, fill: 'currentColor', stroke: 'none' }),
      )
    case 'compass':
      return h('svg', common,
        h('circle', { cx: 12, cy: 12, r: 9 }),
        h('path', { d: 'M15.5 8.5l-2 5-5 2 2-5z' }),
        h('circle', { cx: 12, cy: 12, r: 1.5, fill: 'currentColor', stroke: 'none' }),
      )
    case 'shield':
      return h('svg', common,
        h('path', { d: 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z' }),
        h('path', { d: 'M9 12l2 2 4-4' }),
      )
    case 'running':
      return h('svg', common,
        h('path', { d: 'M12 4.5a7.5 7.5 0 1 1-7.5 7.5' }),
        h('path', { d: 'M5.6 8.8 9.8 11 5.9 12.9Z', fill: 'currentColor', stroke: 'none' }),
      )
    case 'done':
      return h('svg', common, h('path', { d: 'M4 13 9.5 18.5 20 6.5' }))
    case 'abort':
      return h('svg', common,
        h('path', { d: 'M18 4.5v15' }),
        h('path', { d: 'M3 12h10.5' }),
        h('path', { d: 'M10.6 7.8 15.6 12 10.6 16.2Z', fill: 'currentColor', stroke: 'none' }),
      )
    case 'radar':
      return h('svg', common,
        h('circle', { cx: 12, cy: 12, r: 8.5 }),
        h('path', { d: 'M12 12l5-5' }),
        h('circle', { cx: 12, cy: 12, r: 2.2, fill: 'currentColor', stroke: 'none' }),
      )
    case 'update':
      return h('svg', common,
        h('path', { d: 'M4 12a8 8 0 0 1 14-5' }),
        h('path', { d: 'M18 3v4h-4' }),
        h('path', { d: 'M20 12a8 8 0 0 1-14 5' }),
        h('path', { d: 'M6 21v-4h4' }),
      )
    case 'chevron':
      return h('svg', common, h('path', { d: 'M9 6l6 6-6 6' }))
    default:
      return h('svg', common, h('rect', { x: 5, y: 5, width: 14, height: 14 }))
  }
}

function TierVignette(React, tierId) {
  const h = React.createElement
  const svgProps = {
    className: `ppg-vignette-svg ppg-vignette-${tierId}`,
    viewBox: '0 0 56 60',
    fill: 'none',
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': 'true',
  }
  if (tierId === 'light') {
    return h('svg', svgProps,
      h('g', { className: 'ppg-vig-drift', stroke: 'var(--ppg-teal)', strokeWidth: 1.5 },
        h('line', { x1: 6, y1: 16, x2: 12, y2: 16 }),
        h('line', { x1: 44, y1: 24, x2: 50, y2: 24 }),
      ),
      h('path', {
        d: 'M28 6 C18 6 13 14 14 23 C15 29 21 32 23 35 L33 35 C35 32 41 29 42 23 C43 14 38 6 28 6 Z',
        fill: 'var(--ppg-paper)',
        stroke: 'var(--ppg-ink)',
        strokeWidth: 1.75,
        paintOrder: 'stroke',
      }),
      h('path', {
        d: 'M15 20 Q28 24 41 20',
        stroke: 'var(--ppg-teal)',
        strokeWidth: 2,
      }),
      h('path', {
        d: 'M28 6 C23 13 23 26 25 35',
        stroke: 'var(--ppg-rule)',
        strokeWidth: 1,
      }),
      h('path', {
        d: 'M28 6 C33 13 33 26 31 35',
        stroke: 'var(--ppg-rule)',
        strokeWidth: 1,
      }),
      h('path', {
        className: 'ppg-vig-flame',
        d: 'M28 32 L30.5 36.5 L28 39 L25.5 36.5 Z',
        fill: 'var(--ppg-accent-readout)',
        stroke: 'none',
      }),
      h('line', { x1: 24, y1: 35, x2: 24, y2: 43, stroke: 'var(--ppg-ink)', strokeWidth: 1.25 }),
      h('line', { x1: 32, y1: 35, x2: 32, y2: 43, stroke: 'var(--ppg-ink)', strokeWidth: 1.25 }),
      h('rect', {
        x: 22,
        y: 43,
        width: 12,
        height: 8,
        fill: 'var(--ppg-header)',
        stroke: 'var(--ppg-ink)',
        strokeWidth: 1.6,
      }),
      h('circle', { cx: 28, cy: 54, r: 1.6, fill: 'var(--ppg-teal)' }),
    )
  }
  if (tierId === 'standard') {
    return h('svg', svgProps,
      h('g', { className: 'ppg-vig-orbit-ring' },
        h('circle', {
          cx: 28,
          cy: 26,
          r: 20,
          stroke: 'var(--ppg-rule)',
          strokeWidth: 1.1,
          strokeDasharray: '4 3',
        }),
        h('line', { x1: 28, y1: 3, x2: 28, y2: 7, stroke: 'var(--ppg-accent-readout)', strokeWidth: 1.6 }),
        h('line', { x1: 28, y1: 45, x2: 28, y2: 49, stroke: 'var(--ppg-accent-readout)', strokeWidth: 1.6 }),
      ),
      h('g', { className: 'ppg-vig-wing-l' },
        h('rect', {
          x: 4,
          y: 21,
          width: 14,
          height: 10,
          fill: 'var(--ppg-paper)',
          stroke: 'var(--ppg-ink)',
          strokeWidth: 1.5,
        }),
        h('line', { x1: 9, y1: 21, x2: 9, y2: 31, stroke: 'var(--ppg-rule)', strokeWidth: 1 }),
        h('line', { x1: 14, y1: 21, x2: 14, y2: 31, stroke: 'var(--ppg-rule)', strokeWidth: 1 }),
        h('line', { x1: 4, y1: 26, x2: 18, y2: 26, stroke: 'var(--ppg-accent-archive)', strokeWidth: 1 }),
      ),
      h('g', { className: 'ppg-vig-wing-r' },
        h('rect', {
          x: 38,
          y: 21,
          width: 14,
          height: 10,
          fill: 'var(--ppg-paper)',
          stroke: 'var(--ppg-ink)',
          strokeWidth: 1.5,
        }),
        h('line', { x1: 42, y1: 21, x2: 42, y2: 31, stroke: 'var(--ppg-rule)', strokeWidth: 1 }),
        h('line', { x1: 47, y1: 21, x2: 47, y2: 31, stroke: 'var(--ppg-rule)', strokeWidth: 1 }),
        h('line', { x1: 38, y1: 26, x2: 52, y2: 26, stroke: 'var(--ppg-accent-archive)', strokeWidth: 1 }),
      ),
      h('polygon', {
        points: '24,18 32,18 36,22 36,30 32,34 24,34 20,30 20,22',
        fill: 'var(--ppg-paper)',
        stroke: 'var(--ppg-ink)',
        strokeWidth: 1.75,
      }),
      h('circle', { cx: 28, cy: 26, r: 2.8, fill: 'var(--ppg-accent-archive)' }),
      h('line', { x1: 28, y1: 34, x2: 28, y2: 39, stroke: 'var(--ppg-ink)', strokeWidth: 1.5 }),
      h('g', { className: 'ppg-vig-ping', stroke: 'var(--ppg-accent-readout)', strokeWidth: 1.5 },
        h('path', { d: 'M22 42 Q28 46 34 42' }),
        h('path', { d: 'M18 47 Q28 52 38 47' }),
      ),
    )
  }
  return h('svg', svgProps,
    h('g', { className: 'ppg-vig-lock-ring' },
      h('circle', {
        cx: 28,
        cy: 28,
        r: 20,
        stroke: 'var(--ppg-accent-warning)',
        strokeWidth: 1.25,
        strokeDasharray: '6 4',
      }),
    ),
    h('polygon', {
      className: 'ppg-vig-jaw-l',
      points: '7,18 14,18 17,22 17,34 14,38 7,38 10,33 10,23',
      fill: 'var(--ppg-header)',
      stroke: 'var(--ppg-ink)',
      strokeWidth: 1.6,
    }),
    h('polygon', {
      className: 'ppg-vig-jaw-r',
      points: '49,18 42,18 39,22 39,34 42,38 49,38 46,33 46,23',
      fill: 'var(--ppg-header)',
      stroke: 'var(--ppg-ink)',
      strokeWidth: 1.6,
    }),
    h('polygon', {
      points: '22,14 34,14 39,19 39,37 34,42 22,42 17,37 17,19',
      fill: 'var(--ppg-paper)',
      stroke: 'var(--ppg-ink)',
      strokeWidth: 1.85,
    }),
    h('rect', { x: 22, y: 20, width: 12, height: 3, fill: 'var(--ppg-accent-warning)' }),
    h('polygon', {
      points: '28,25 32,29 28,33 24,29',
      fill: 'var(--ppg-accent-readout)',
      stroke: 'var(--ppg-ink)',
      strokeWidth: 1.1,
    }),
    h('line', {
      className: 'ppg-vig-scan-bar',
      x1: 20,
      y1: 28,
      x2: 36,
      y2: 28,
      stroke: 'var(--ppg-accent-warning)',
      strokeWidth: 1.6,
    }),
  )
}

function readSurfacePref() {
  try {
    if (typeof localStorage === 'undefined') return 'auto'
    const v = localStorage.getItem(SURFACE_STORAGE_KEY)
    return v === 'paper' || v === 'ink' || v === 'auto' ? v : 'auto'
  } catch {
    return 'auto'
  }
}

function writeSurfacePref(mode) {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(SURFACE_STORAGE_KEY, mode)
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent(SURFACE_CHANGED_EVENT, { detail: { mode } }))
    }
  } catch { /* noop */ }
}

function readCapsuleSfxPref() {
  try {
    if (typeof localStorage === 'undefined') return true
    return localStorage.getItem(CAPSULE_SFX_STORAGE_KEY) !== '0'
  } catch {
    return true
  }
}

function writeCapsuleSfxPref(enabled) {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(CAPSULE_SFX_STORAGE_KEY, enabled ? '1' : '0')
  } catch { /* noop */ }
}

let capsuleAudioCtx = null

function playCapsuleDetentSound(tierId, comboCount, isSameTap) {
  try {
    if (typeof window === 'undefined') return
    const AudioCtor = window.AudioContext || window.webkitAudioContext
    if (typeof AudioCtor !== 'function') return
    if (!capsuleAudioCtx || capsuleAudioCtx.state === 'closed') capsuleAudioCtx = new AudioCtor()
    if (capsuleAudioCtx.state === 'suspended' && typeof capsuleAudioCtx.resume === 'function') {
      capsuleAudioCtx.resume().catch(() => {})
    }
    const ctx = capsuleAudioCtx
    const now = ctx.currentTime
    const ratio = CAPSULE_PENTATONIC_RATIOS[
      Math.min(CAPSULE_PENTATONIC_RATIOS.length - 1, Math.max(0, Math.floor((comboCount - 1) / 2)))
    ]
    const durScale = isSameTap ? 0.7 : 1
    const gainScale = isSameTap ? 0.75 : 1
    const totalEnd = now + (tierId === 'strict' ? 0.056 : 0.036) * durScale

    const master = ctx.createGain()
    master.gain.setValueAtTime(0.055 * gainScale, now)
    master.gain.setValueAtTime(0.055 * gainScale, Math.max(now + 0.005, totalEnd - 0.006))
    master.gain.exponentialRampToValueAtTime(0.0001, totalEnd)
    master.connect(ctx.destination)

    if (tierId === 'light') {
      const osc = ctx.createOscillator()
      const oscGain = ctx.createGain()
      osc.type = 'triangle'
      osc.frequency.setValueAtTime(880 * ratio, now)
      osc.frequency.exponentialRampToValueAtTime(1320 * ratio, now + 0.02 * durScale)
      oscGain.gain.setValueAtTime(0.0001, now)
      oscGain.gain.linearRampToValueAtTime(0.7, now + 0.002)
      oscGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.024 * durScale)
      osc.connect(oscGain)
      oscGain.connect(master)
      osc.start(now)
      osc.stop(now + 0.028 * durScale)
    } else if (tierId === 'strict') {
      const thud = ctx.createOscillator()
      const thudGain = ctx.createGain()
      thud.type = 'sine'
      thud.frequency.setValueAtTime(230, now)
      thud.frequency.exponentialRampToValueAtTime(92, now + 0.042 * durScale)
      thudGain.gain.setValueAtTime(0.0001, now)
      thudGain.gain.linearRampToValueAtTime(0.72, now + 0.002)
      thudGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.044 * durScale)
      thud.connect(thudGain)
      thudGain.connect(master)
      thud.start(now)
      thud.stop(now + 0.048 * durScale)

      const latchAt = now + 0.009 * durScale
      const latch = ctx.createOscillator()
      const latchGain = ctx.createGain()
      latch.type = 'triangle'
      latch.frequency.setValueAtTime(680 * ratio, latchAt)
      latch.frequency.exponentialRampToValueAtTime(500 * ratio, latchAt + 0.026 * durScale)
      latchGain.gain.setValueAtTime(0.0001, latchAt)
      latchGain.gain.linearRampToValueAtTime(0.45, latchAt + 0.002)
      latchGain.gain.exponentialRampToValueAtTime(0.0001, latchAt + 0.028 * durScale)
      latch.connect(latchGain)
      latchGain.connect(master)
      latch.start(latchAt)
      latch.stop(latchAt + 0.032 * durScale)
    } else {
      const osc = ctx.createOscillator()
      const oscGain = ctx.createGain()
      osc.type = 'sine'
      osc.frequency.setValueAtTime(520 * ratio, now)
      osc.frequency.exponentialRampToValueAtTime(660 * ratio, now + 0.024 * durScale)
      oscGain.gain.setValueAtTime(0.0001, now)
      oscGain.gain.linearRampToValueAtTime(0.7, now + 0.002)
      oscGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.026 * durScale)
      osc.connect(oscGain)
      oscGain.connect(master)
      osc.start(now)
      osc.stop(now + 0.03 * durScale)
    }

    const noiseStart = tierId === 'strict' ? now + 0.009 * durScale : now
    const noiseDur = tierId === 'strict' ? 0.016 * durScale : 0.02 * durScale
    const bufLen = Math.max(128, Math.floor(ctx.sampleRate * noiseDur))
    const buf = ctx.createBuffer(1, bufLen, ctx.sampleRate)
    const data = buf.getChannelData(0)
    for (let i = 0; i < bufLen; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / bufLen)

    const noise = ctx.createBufferSource()
    noise.buffer = buf
    const filter = ctx.createBiquadFilter()
    filter.type = tierId === 'light' ? 'highpass' : 'bandpass'
    filter.frequency.setValueAtTime(tierId === 'light' ? 2600 : tierId === 'strict' ? 1150 : 1400, noiseStart)
    if (tierId === 'strict') filter.Q.setValueAtTime(1.4, noiseStart)
    const nGain = ctx.createGain()
    nGain.gain.setValueAtTime(0.0001, noiseStart)
    nGain.gain.linearRampToValueAtTime(tierId === 'strict' ? 0.35 : 0.55, noiseStart + 0.002)
    nGain.gain.exponentialRampToValueAtTime(0.0001, noiseStart + noiseDur)
    noise.connect(filter)
    filter.connect(nGain)
    nGain.connect(master)
    noise.start(noiseStart)
    noise.stop(noiseStart + noiseDur + 0.004)
  } catch { /* noop */ }
}

function detectHostDark() {
  try {
    if (typeof document !== 'undefined') {
      if (document.body?.hasAttribute('data-ds-dark-theme') || document.documentElement?.hasAttribute('data-ds-dark-theme')) {
        return true
      }
    }
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      return window.matchMedia('(prefers-color-scheme: dark)').matches
    }
  } catch { /* noop */ }
  return false
}

function resolveSurface(pref) {
  if (pref === 'paper' || pref === 'ink') return pref
  return detectHostDark() ? 'ink' : 'paper'
}

function useDossierSurface(React) {
  const { useState, useEffect, useCallback } = React
  const [pref, setPref] = useState(readSurfacePref)
  const [surface, setSurface] = useState(() => resolveSurface(pref))

  useEffect(() => {
    const sync = () => {
      const p = readSurfacePref()
      setPref(p)
      setSurface(resolveSurface(p))
    }
    sync()
    let observer = null
    if (typeof MutationObserver === 'function' && typeof document !== 'undefined') {
      observer = new MutationObserver(sync)
      if (document.body) observer.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] })
      if (document.documentElement) observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-ds-dark-theme'] })
    }
    let mql = null
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      mql = window.matchMedia('(prefers-color-scheme: dark)')
      if (typeof mql.addEventListener === 'function') mql.addEventListener('change', sync)
    }
    const onCustom = () => sync()
    const onStorage = (ev) => {
      if (ev && ev.key && ev.key !== SURFACE_STORAGE_KEY) return
      sync()
    }
    if (typeof window !== 'undefined') {
      window.addEventListener(SURFACE_CHANGED_EVENT, onCustom)
      window.addEventListener('storage', onStorage)
    }
    return () => {
      if (observer) observer.disconnect()
      if (mql && typeof mql.removeEventListener === 'function') mql.removeEventListener('change', sync)
      if (typeof window !== 'undefined') {
        window.removeEventListener(SURFACE_CHANGED_EVENT, onCustom)
        window.removeEventListener('storage', onStorage)
      }
    }
  }, [])

  const selectPref = useCallback((nextPref) => {
    writeSurfacePref(nextPref)
    setPref(nextPref)
    setSurface(resolveSurface(nextPref))
  }, [])

  return { pref, surface, selectPref }
}

const DEFAULT_FALLBACK_LIMITS = {
  sectionOrder: { min: 0, max: 1000, step: 1 },
  maxScriptWrites: { min: 1, max: 50, step: 1 },
  microReadWindow: { min: 200, max: 20000, step: 100 },
  microReadTimes: { min: 2, max: 20, step: 1 },
  cmdFailureTimes: { min: 2, max: 20, step: 1 },
  cooldownSteps: { min: 1, max: 50, step: 1 },
  maxPostEditVerifySteps: { min: 0, max: 20, step: 1 },
  maxTotalPostEditVerifySteps: { min: 0, max: 50, step: 1 },
  maxWorkerSubagents: { min: 0, max: 8, step: 1 },
  reviewSubagentCount: { min: 0, max: 4, step: 1 },
  forcePlanAfterSteps: { min: 0, max: 20, step: 1 },
  periodicAnchorEveryN: { min: 0, max: 50, step: 1 },
  reviewAnchorEveryN: { min: 0, max: 50, step: 1 },
}

const DEFAULT_PROFILES_CLIENT = {
  light: {
    label: '轻量',
    guidance: true,
    guidanceMode: 'fast',
    gates: { a: false, b: true, c: true, d: true, e: true },
    maxPostEditVerifySteps: 2,
    maxTotalPostEditVerifySteps: 3,
    subagents: { maxWorkerSubagents: 0, reviewSubagentCount: 0 },
    reviewTier: 'L1',
    turbo: { enabled: true, forcePlanMode: 'off', forcePlanAfterSteps: 1, forcePlanEffort: 'keep', periodicAnchorEveryN: 0, reviewAnchorEveryN: 4 },
  },
  standard: {
    label: '标准',
    guidance: true,
    guidanceMode: 'standard',
    gates: { a: true, b: true, c: true, d: true, e: true },
    maxPostEditVerifySteps: 2,
    maxTotalPostEditVerifySteps: 3,
    subagents: { maxWorkerSubagents: 2, reviewSubagentCount: 1 },
    reviewTier: 'L2',
    turbo: { enabled: true, forcePlanMode: 'off', forcePlanAfterSteps: 1, forcePlanEffort: 'keep', periodicAnchorEveryN: 0, reviewAnchorEveryN: 4 },
  },
  strict: {
    label: '严格',
    guidance: true,
    guidanceMode: 'rigorous',
    gates: { a: true, b: true, c: true, d: true, e: true },
    maxPostEditVerifySteps: 2,
    maxTotalPostEditVerifySteps: 4,
    subagents: { maxWorkerSubagents: 3, reviewSubagentCount: 2 },
    reviewTier: 'L3',
    turbo: { enabled: true, forcePlanMode: 'off', forcePlanAfterSteps: 1, forcePlanEffort: 'keep', periodicAnchorEveryN: 0, reviewAnchorEveryN: 4 },
  },
}

async function fetchJson(url, options = {}) {
  const timeoutMs = options.timeoutMs || FETCH_TIMEOUT_MS
  const controller = typeof AbortController === 'function' ? new AbortController() : null
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null
  try {
    const res = await fetch(url, {
      ...options,
      signal: controller ? controller.signal : undefined,
      headers: {
        'content-type': 'application/json',
        ...(options.headers || {}),
      },
    })
    const text = await res.text()
    let data = null
    try {
      data = JSON.parse(text)
    } catch {
      throw new Error(`HTTP ${res.status}: ${text.slice(0, 120)}`)
    }
    return { status: res.status, ok: res.ok, data }
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function readConfig() {
  const { status, data } = await fetchJson(CONFIG_PATH, { method: 'GET' })
  if (status >= 400 || !data?.ok) throw new Error(data?.error || `HTTP ${status}`)
  return data
}

async function writeConfig(patch) {
  const { status, data } = await fetchJson(CONFIG_PATH, {
    method: 'PUT',
    body: JSON.stringify(patch),
  })
  if (status >= 400 || !data?.ok) {
    const detail = Array.isArray(data?.errors) ? data.errors.join('；') : data?.error || `HTTP ${status}`
    throw new Error(detail)
  }
  return data
}

async function readVersionStatus(force = false) {
  const url = force ? `${VERSION_PATH}?force=1` : VERSION_PATH
  const { status, data } = await fetchJson(url, { method: 'GET' })
  if (status >= 400 || !data?.ok) {
    throw new Error(data?.error || `HTTP ${status}`)
  }
  return data
}

async function triggerPluginUpdate() {
  const { status, data } = await fetchJson(UPDATE_PATH, {
    method: 'POST',
    body: JSON.stringify({}),
    timeoutMs: UPDATE_TIMEOUT_MS,
  })
  if (status >= 400 || !data?.ok) {
    throw new Error(data?.error || `HTTP ${status}`)
  }
  return data
}

function formatList(arr, linesOnly = false) {
  if (!Array.isArray(arr)) return ''
  return arr.join(linesOnly ? '\n' : ', ')
}

function splitList(text, linesOnly = false) {
  const parts = linesOnly ? String(text).split(/\r?\n/) : String(text).split(/[\n,]/)
  return Array.from(new Set(parts.map((s) => s.trim()).filter(Boolean)))
}

function resolveProfileClient(cfg, profileId) {
  const base = DEFAULT_PROFILES_CLIENT[profileId] || DEFAULT_PROFILES_CLIENT.standard
  const raw = cfg?.profiles?.[profileId] || {}
  return {
    label: raw.label || base.label,
    guidance: typeof raw.guidance === 'boolean' ? raw.guidance : base.guidance,
    guidanceMode: raw.guidanceMode || base.guidanceMode,
    gates: { ...base.gates, ...(raw.gates || {}) },
    maxPostEditVerifySteps: typeof raw.maxPostEditVerifySteps === 'number' ? raw.maxPostEditVerifySteps : base.maxPostEditVerifySteps,
    maxTotalPostEditVerifySteps: typeof raw.maxTotalPostEditVerifySteps === 'number' ? raw.maxTotalPostEditVerifySteps : base.maxTotalPostEditVerifySteps,
    subagents: { ...base.subagents, ...(raw.subagents || {}) },
    reviewTier: raw.reviewTier || base.reviewTier,
    turbo: { ...base.turbo, ...(raw.turbo || {}) },
  }
}

function countArmedGates(gates) {
  return GATE_DEFS.filter((g) => Boolean(gates?.[g.key])).length
}

function parseVersionSummary(ver) {
  if (!ver) return { label: '版本未读取', tone: 'muted' }
  if (ver.status === 'update-available') return { label: `发现新版本 v${ver.latestVersion}`, tone: 'readout' }
  if (ver.status === 'pending-reload') return { label: `待重载 v${ver.diskVersion}`, tone: 'readout' }
  if (ver.status === 'up-to-date') return { label: '已是最新', tone: 'teal' }
  if (ver.status === 'ahead') return { label: `本地超前 v${ver.runningVersion}`, tone: 'teal' }
  return { label: ver.status || '未知状态', tone: 'muted' }
}

function cloneJson(v) {
  return JSON.parse(JSON.stringify(v))
}

function applyDraftsToConfig(baseConfig, listDrafts, numDrafts, profileIntDrafts) {
  if (!baseConfig) return null
  const next = cloneJson(baseConfig)
  if (numDrafts && typeof numDrafts === 'object') {
    for (const [k, raw] of Object.entries(numDrafts)) {
      const parsed = Number(raw)
      if (!Number.isInteger(parsed)) continue
      if (k.startsWith('turbo.')) {
        const tk = k.slice(6)
        next.turbo = { ...(next.turbo || {}), [tk]: parsed }
      } else {
        next[k] = parsed
      }
    }
  }
  if (profileIntDrafts && typeof profileIntDrafts === 'object') {
    next.profiles = { ...(next.profiles || {}) }
    for (const [k, raw] of Object.entries(profileIntDrafts)) {
      const parsed = Number(raw)
      if (!Number.isInteger(parsed)) continue
      const parts = k.split('.')
      if (parts.length === 4 && parts[0] === 'profile') {
        const [, pid, sec, field] = parts
        const prof = { ...(next.profiles[pid] || {}) }
        prof[sec] = { ...(prof[sec] || {}), [field]: parsed }
        next.profiles[pid] = prof
      }
    }
  }
  if (listDrafts?.extraMutate !== undefined) {
    next.toolsets = { ...(next.toolsets || {}), extraMutate: splitList(listDrafts.extraMutate) }
  }
  if (listDrafts?.extraShell !== undefined) {
    next.toolsets = { ...(next.toolsets || {}), extraShell: splitList(listDrafts.extraShell) }
  }
  if (listDrafts?.extraReadonly !== undefined) {
    next.toolsets = { ...(next.toolsets || {}), extraReadonly: splitList(listDrafts.extraReadonly) }
  }
  if (listDrafts?.envNoisePatterns !== undefined) {
    next.envNoisePatterns = splitList(listDrafts.envNoisePatterns, true)
  }
  if (listDrafts?.whitelistHosts !== undefined) {
    next.turbo = { ...(next.turbo || {}), whitelistHosts: splitList(listDrafts.whitelistHosts) }
  }
  return next
}

function computeConfigDiff(baseline, next) {
  if (!baseline || typeof baseline !== 'object') {
    const { activeProfile: _omitted, ...rest } = next
    return rest
  }
  const diff = {}
  const scalarKeys = [
    'enabled', 'guidance', 'sectionOrder', 'maxScriptWrites',
    'microReadWindow', 'microReadTimes', 'cmdFailureTimes', 'cooldownSteps',
    'maxPostEditVerifySteps', 'maxTotalPostEditVerifySteps',
  ]
  for (const k of scalarKeys) {
    if (next[k] !== undefined && next[k] !== baseline[k]) diff[k] = next[k]
  }
  if (JSON.stringify(next.envNoisePatterns) !== JSON.stringify(baseline.envNoisePatterns)) {
    diff.envNoisePatterns = next.envNoisePatterns
  }
  if (next.gates && typeof next.gates === 'object') {
    const gDiff = {}
    for (const gk of ['a', 'b', 'c', 'd', 'e']) {
      if (next.gates[gk] !== undefined && next.gates[gk] !== baseline.gates?.[gk]) gDiff[gk] = next.gates[gk]
    }
    if (Object.keys(gDiff).length > 0) diff.gates = gDiff
  }
  if (next.toolsets && typeof next.toolsets === 'object') {
    const tsDiff = {}
    for (const tk of ['extraMutate', 'extraShell', 'extraReadonly']) {
      if (JSON.stringify(next.toolsets[tk]) !== JSON.stringify(baseline.toolsets?.[tk])) {
        tsDiff[tk] = next.toolsets[tk]
      }
    }
    if (Object.keys(tsDiff).length > 0) diff.toolsets = tsDiff
  }
  if (next.turbo && typeof next.turbo === 'object') {
    const tDiff = {}
    for (const tk of Object.keys(next.turbo)) {
      if (JSON.stringify(next.turbo[tk]) !== JSON.stringify(baseline.turbo?.[tk])) {
        tDiff[tk] = next.turbo[tk]
      }
    }
    if (Object.keys(tDiff).length > 0) diff.turbo = tDiff
  }
  if (next.profiles && typeof next.profiles === 'object') {
    const pDiff = {}
    for (const pid of ['light', 'standard', 'strict']) {
      const np = next.profiles[pid]
      const bp = baseline.profiles?.[pid]
      if (np && JSON.stringify(np) !== JSON.stringify(bp)) {
        const pd = {}
        if (np.label !== bp?.label) pd.label = np.label
        if (np.guidance !== bp?.guidance) pd.guidance = np.guidance
        if (np.guidanceMode !== bp?.guidanceMode) pd.guidanceMode = np.guidanceMode
        if (np.reviewTier !== bp?.reviewTier) pd.reviewTier = np.reviewTier
        if (np.maxPostEditVerifySteps !== bp?.maxPostEditVerifySteps) pd.maxPostEditVerifySteps = np.maxPostEditVerifySteps
        if (np.maxTotalPostEditVerifySteps !== bp?.maxTotalPostEditVerifySteps) pd.maxTotalPostEditVerifySteps = np.maxTotalPostEditVerifySteps
        if (JSON.stringify(np.gates) !== JSON.stringify(bp?.gates)) pd.gates = np.gates
        if (JSON.stringify(np.subagents) !== JSON.stringify(bp?.subagents)) pd.subagents = np.subagents
        if (JSON.stringify(np.turbo) !== JSON.stringify(bp?.turbo)) pd.turbo = np.turbo
        if (Object.keys(pd).length > 0) pDiff[pid] = pd
      }
    }
    if (Object.keys(pDiff).length > 0) diff.profiles = pDiff
  }
  return diff
}

function broadcastConfigChanged(nextConfig, sourceId = null) {
  try {
    if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function' || typeof CustomEvent !== 'function') return
    window.dispatchEvent(new CustomEvent(CONFIG_CHANGED_EVENT, { detail: { config: nextConfig, sourceId } }))
  } catch { /* noop */ }
}

function StepperIntField(React, props) {
  const h = React.createElement
  const { id, label, value, min, max, step = 1, hint, error, zeroTag, onChangeValue } = props
  const errId = `${id}-err`
  const hintId = `${id}-hint`
  const parsedNum = Number(value)
  const validNum = String(value).trim() !== '' && Number.isInteger(parsedNum)
  const canDec = !validNum || parsedNum > min
  const canInc = !validNum || parsedNum < max
  const showZeroBadge = zeroTag && validNum && parsedNum === 0

  const stepBy = (delta) => {
    const base = validNum ? parsedNum : min
    const next = Math.max(min, Math.min(max, base + delta))
    onChangeValue(String(next))
  }

  const describedBy = [hint ? hintId : null, error ? errId : null].filter(Boolean).join(' ') || undefined

  return h('div', { className: 'ppg-field-row' }, [
    h('div', { key: 'head', className: 'ppg-field-head' }, [
      h('label', { key: 'lbl', className: 'ppg-field-label', htmlFor: id }, label),
      showZeroBadge
        ? h('span', { key: 'zero', className: 'ppg-tag ppg-tag-readout' }, zeroTag)
        : h('span', { key: 'rng', className: 'ppg-hint', style: { fontFamily: 'var(--ppg-font-mono)' } }, `${min}–${max}`),
    ]),
    h('div', {
      key: 'ctrl',
      className: error ? 'ppg-stepper ppg-stepper-invalid' : 'ppg-stepper',
    }, [
      h('button', {
        key: 'dec',
        type: 'button',
        className: 'ppg-stepper-btn',
        disabled: !canDec,
        'aria-label': `减少 ${label}`,
        onClick: () => stepBy(-step),
      }, '−'),
      h('input', {
        key: 'inp',
        id,
        type: 'number',
        min,
        max,
        step,
        value,
        className: 'ppg-stepper-input',
        'aria-invalid': error ? 'true' : 'false',
        'aria-describedby': describedBy,
        onChange: (ev) => onChangeValue(ev.target.value),
      }),
      h('button', {
        key: 'inc',
        type: 'button',
        className: 'ppg-stepper-btn',
        disabled: !canInc,
        'aria-label': `增加 ${label}`,
        onClick: () => stepBy(step),
      }, '+'),
    ]),
    hint ? h('span', { key: 'hint', id: hintId, className: 'ppg-hint' }, hint) : null,
    error ? h('span', { key: 'err', id: errId, className: 'ppg-field-err' }, error) : null,
  ])
}

function createPanel(React) {
  const { useState, useEffect, useCallback, useRef, useMemo } = React
  const h = React.createElement

  function ConfigPanel() {
    const { pref: surfacePref, surface, selectPref: selectSurfacePref } = useDossierSurface(React)
    const [config, setConfig] = useState(null)
    const [defaults, setDefaults] = useState(null)
    const [capabilities, setCapabilities] = useState(null)
    const [missing, setMissing] = useState([])
    const [skillInfo, setSkillInfo] = useState(null)
    const [turboDiag, setTurboDiag] = useState(null)
    const [pluginVersion, setPluginVersion] = useState('')
    const [editingProfile, setEditingProfile] = useState('standard')
    const [listDrafts, setListDrafts] = useState({})
    const [numDrafts, setNumDrafts] = useState({})
    const [profileIntDrafts, setProfileIntDrafts] = useState({})
    const [fieldErrors, setFieldErrors] = useState({})
    const [status, setStatus] = useState(null)
    const [busy, setBusy] = useState(false)
    const [unreachable, setUnreachable] = useState(false)

    const [versionState, setVersionState] = useState(null)
    const [versionBusy, setVersionBusy] = useState(false)
    const [updatingPlugin, setUpdatingPlugin] = useState(false)

    const lastSavedRef = useRef('')
    const configRef = useRef(null)
    const listDraftsRef = useRef({})
    const numDraftsRef = useRef({})
    const profileIntDraftsRef = useRef({})
    const fieldErrorsRef = useRef({})
    const busyRef = useRef(false)
    const verSeqRef = useRef(0)
    const reloadTimerRef = useRef(null)
    const mountedRef = useRef(true)
    const rootRef = useRef(null)
    const instanceIdRef = useRef(`panel-${Math.random().toString(36).slice(2)}`)

    configRef.current = config
    listDraftsRef.current = listDrafts
    numDraftsRef.current = numDrafts
    profileIntDraftsRef.current = profileIntDrafts
    fieldErrorsRef.current = fieldErrors
    busyRef.current = busy

    const updateFieldErrors = useCallback((updater) => {
      setFieldErrors((prev) => {
        const next = typeof updater === 'function' ? updater(prev) : updater
        fieldErrorsRef.current = next
        return next
      })
    }, [])

    const syncDraftsFromConfig = useCallback((cfg) => {
      setListDrafts({})
      listDraftsRef.current = {}
      setNumDrafts({})
      numDraftsRef.current = {}
      setProfileIntDrafts({})
      profileIntDraftsRef.current = {}
      updateFieldErrors({})
      lastSavedRef.current = JSON.stringify(cfg)
    }, [updateFieldErrors])

    const applySnapshot = useCallback((body) => {
      if (!mountedRef.current) return
      setConfig(body.config)
      setDefaults(body.defaults)
      setCapabilities(body.capabilities || null)
      setMissing(Array.isArray(body.missing) ? body.missing : [])
      setSkillInfo(body.skill || null)
      setTurboDiag(body.turbo || null)
      setPluginVersion(body.version || '')
      setEditingProfile(body.config?.activeProfile || 'standard')
      syncDraftsFromConfig(body.config)
      setUnreachable(false)
    }, [syncDraftsFromConfig])

    const refreshVersion = useCallback(async (force = false) => {
      const seq = ++verSeqRef.current
      setVersionBusy(true)
      try {
        const info = await readVersionStatus(force)
        if (!mountedRef.current || seq !== verSeqRef.current) return
        setVersionState(info)
        if (force) {
          setStatus({
            kind: info.status === 'update-available' ? 'warn' : 'ok',
            text: info.status === 'update-available'
              ? `发现新版本 v${info.latestVersion}，可点击「一键更新」升级。`
              : `版本检测完成：${parseVersionSummary(info).label}`,
          })
        }
      } catch (e) {
        if (!mountedRef.current || seq !== verSeqRef.current) return
        const msg = e?.message || String(e)
        setVersionState((prev) => ({ ...(prev || {}), ok: false, error: msg }))
        if (force) setStatus({ kind: 'err', text: `版本检测失败：${msg}` })
      } finally {
        if (mountedRef.current && seq === verSeqRef.current) setVersionBusy(false)
      }
    }, [])

    useEffect(() => {
      mountedRef.current = true
      injectStyles()
      activeMountCount += 1
      let cancelled = false
      readConfig()
        .then((body) => {
          if (cancelled) return
          applySnapshot(body)
        })
        .catch((e) => {
          if (cancelled) return
          setUnreachable(true)
          setStatus({ kind: 'err', text: `读取配置失败：${e.message}` })
        })
      void refreshVersion(false)

      const onExternal = (ev) => {
        if (ev?.detail?.sourceId === instanceIdRef.current) return
        const nextCfg = ev?.detail?.config
        if (!nextCfg || !mountedRef.current) return
        const current = configRef.current
        const staged = applyDraftsToConfig(current, listDraftsRef.current, numDraftsRef.current, profileIntDraftsRef.current)
        const dirty = Boolean(current) && (
          JSON.stringify(staged) !== lastSavedRef.current ||
          Object.keys(fieldErrorsRef.current || {}).length > 0
        )
        if (dirty) {
          setConfig((prev) => (prev ? { ...prev, activeProfile: nextCfg.activeProfile } : nextCfg))
          setEditingProfile(nextCfg.activeProfile || 'standard')
          try {
            const baseline = JSON.parse(lastSavedRef.current || '{}')
            baseline.activeProfile = nextCfg.activeProfile
            lastSavedRef.current = JSON.stringify(baseline)
          } catch { /* noop */ }
          setStatus({ kind: 'warn', text: '外部已切换档位，面板未保存改动已保留。' })
          return
        }
        setConfig(nextCfg)
        setEditingProfile(nextCfg.activeProfile || 'standard')
        syncDraftsFromConfig(nextCfg)
      }
      if (typeof window !== 'undefined') window.addEventListener(CONFIG_CHANGED_EVENT, onExternal)
      return () => {
        cancelled = true
        mountedRef.current = false
        if (reloadTimerRef.current) {
          clearTimeout(reloadTimerRef.current)
          reloadTimerRef.current = null
        }
        if (typeof window !== 'undefined') window.removeEventListener(CONFIG_CHANGED_EVENT, onExternal)
        activeMountCount = Math.max(0, activeMountCount - 1)
        removeStylesIfUnused()
      }
    }, [applySnapshot, refreshVersion, syncDraftsFromConfig])

    const updateNumber = useCallback((key, raw, min, max, integer = true) => {
      setNumDrafts((prev) => {
        const next = { ...prev, [key]: raw }
        numDraftsRef.current = next
        return next
      })
      const trimmed = String(raw).trim()
      if (trimmed === '') {
        updateFieldErrors((prev) => ({ ...prev, [key]: '不能留空' }))
        return
      }
      const num = Number(trimmed)
      if (!Number.isFinite(num) || (integer && !Number.isInteger(num))) {
        updateFieldErrors((prev) => ({ ...prev, [key]: integer ? '必须为整数' : '必须为数字' }))
        return
      }
      if (num < min || num > max) {
        updateFieldErrors((prev) => ({ ...prev, [key]: `取值范围 ${min}–${max}` }))
        return
      }
      updateFieldErrors((prev) => {
        if (!(key in prev)) return prev
        const next = { ...prev }
        delete next[key]
        return next
      })
    }, [updateFieldErrors])

    const updateProfileField = useCallback((profileId, section, key, value) => {
      setConfig((prev) => {
        if (!prev) return prev
        const profiles = { ...(prev.profiles || {}) }
        const prof = resolveProfileClient(prev, profileId)
        const nextProf = {
          ...prof,
          [section]: section === 'gates' || section === 'subagents' || section === 'turbo'
            ? { ...(prof[section] || {}), [key]: value }
            : value,
        }
        if (section === 'guidanceMode' || section === 'reviewTier') {
          nextProf[section] = value
        }
        profiles[profileId] = nextProf
        return { ...prev, profiles }
      })
    }, [])

    const updateProfileInt = useCallback((profileId, section, key, raw, min, max) => {
      const errKey = `profile.${profileId}.${section}.${key}`
      setProfileIntDrafts((prev) => {
        const next = { ...prev, [errKey]: raw }
        profileIntDraftsRef.current = next
        return next
      })
      const trimmed = String(raw).trim()
      if (trimmed === '') {
        updateFieldErrors((prev) => ({ ...prev, [errKey]: '不能留空' }))
        return
      }
      const num = Number(trimmed)
      if (!Number.isFinite(num) || !Number.isInteger(num)) {
        updateFieldErrors((prev) => ({ ...prev, [errKey]: '必须为整数' }))
        return
      }
      if (num < min || num > max) {
        updateFieldErrors((prev) => ({ ...prev, [errKey]: `取值范围 ${min}–${max}` }))
        return
      }
      updateFieldErrors((prev) => {
        if (!(errKey in prev)) return prev
        const next = { ...prev }
        delete next[errKey]
        return next
      })
    }, [updateFieldErrors])

    const stagedConfig = useMemo(() => {
      return applyDraftsToConfig(config, listDrafts, numDrafts, profileIntDrafts)
    }, [config, listDrafts, numDrafts, profileIntDrafts])

    const hasUnsavedChanges = useMemo(() => {
      if (!config || !stagedConfig) return false
      if (Object.keys(fieldErrors).length > 0) return true
      return JSON.stringify(stagedConfig) !== lastSavedRef.current
    }, [config, stagedConfig, fieldErrors])

    const save = useCallback(async (patch, okText = null) => {
      setBusy(true)
      busyRef.current = true
      setStatus(null)
      try {
        const body = await writeConfig(patch)
        if (!mountedRef.current) return
        setConfig(body.config)
        setDefaults(body.defaults)
        setCapabilities(body.capabilities || null)
        setMissing(Array.isArray(body.missing) ? body.missing : [])
        setSkillInfo(body.skill || null)
        setTurboDiag(body.turbo || null)
        setPluginVersion(body.version || '')
        syncDraftsFromConfig(body.config)
        broadcastConfigChanged(body.config, instanceIdRef.current)
        setStatus({
          kind: body.persisted === false ? 'warn' : 'ok',
          text: okText || (body.persisted === false
            ? '已在内存生效，但写入配置文件失败。'
            : '已保存并即时生效，无需重启宿主。'),
        })
      } catch (e) {
        if (mountedRef.current) setStatus({ kind: 'err', text: `保存失败：${e.message}` })
      } finally {
        if (mountedRef.current) {
          setBusy(false)
          busyRef.current = false
        }
      }
    }, [syncDraftsFromConfig])

    /** 仅切换当前生效档位：若有未保存草稿，则保留面板草稿与错标，避免静默清空。 */
    const activateProfileOnly = useCallback(async (targetId) => {
      if (busyRef.current) return
      setBusy(true)
      busyRef.current = true
      setStatus(null)
      try {
        const body = await writeConfig({ activeProfile: targetId })
        if (!mountedRef.current) return
        const current = configRef.current
        const currentStaged = applyDraftsToConfig(
          current,
          listDraftsRef.current,
          numDraftsRef.current,
          profileIntDraftsRef.current,
        )
        const dirty = Boolean(current) && (
          JSON.stringify(currentStaged) !== lastSavedRef.current ||
          Object.keys(fieldErrorsRef.current || {}).length > 0
        )
        setDefaults(body.defaults)
        setCapabilities(body.capabilities || null)
        setTurboDiag(body.turbo || null)
        if (dirty) {
          setConfig((prev) => (prev ? { ...prev, activeProfile: targetId } : body.config))
          try {
            const baseline = JSON.parse(lastSavedRef.current || '{}')
            baseline.activeProfile = targetId
            lastSavedRef.current = JSON.stringify(baseline)
          } catch { /* noop */ }
          broadcastConfigChanged(body.config, instanceIdRef.current)
          setStatus({
            kind: 'warn',
            text: `已切换生效档位为「${PROFILE_STOPS.find((s) => s.id === targetId)?.label || targetId}」，面板未保存改动已保留。`,
          })
        } else {
          setConfig(body.config)
          syncDraftsFromConfig(body.config)
          broadcastConfigChanged(body.config, instanceIdRef.current)
          setStatus({
            kind: 'ok',
            text: `已切换生效档位为「${PROFILE_STOPS.find((s) => s.id === targetId)?.label || targetId}」。`,
          })
        }
      } catch (e) {
        if (mountedRef.current) setStatus({ kind: 'err', text: `切换档位失败：${e.message}` })
      } finally {
        if (mountedRef.current) {
          setBusy(false)
          busyRef.current = false
        }
      }
    }, [syncDraftsFromConfig])

    const onSave = useCallback(() => {
      if (busyRef.current) return
      const curErrs = fieldErrorsRef.current || {}
      const errKeys = Object.keys(curErrs)
      if (errKeys.length > 0) {
        const firstKey = errKeys[0]
        if (firstKey.startsWith('profile.')) {
          const pid = firstKey.split('.')[1]
          const stop = PROFILE_STOPS.find((s) => s.id === pid)
          if (stop) setEditingProfile(pid)
          setStatus({ kind: 'err', text: `「${stop?.label || pid}」档位存在格式或范围错误（${curErrs[firstKey]}），已定位到该档位。` })
        } else {
          setStatus({ kind: 'err', text: `存在格式或范围错误（${curErrs[firstKey]}），请先修正红色标出的输入项。` })
        }
        return
      }
      const nextPayload = applyDraftsToConfig(
        configRef.current,
        listDraftsRef.current,
        numDraftsRef.current,
        profileIntDraftsRef.current,
      )
      if (!nextPayload) return
      let baseline = null
      try { baseline = lastSavedRef.current ? JSON.parse(lastSavedRef.current) : null } catch { baseline = null }
      const diff = computeConfigDiff(baseline, nextPayload)
      // 同步 03/04 区可被档位覆盖的全局项至三个档位，确保面板保存即时在运行期生效
      const profileMirror = {}
      if (diff.guidance !== undefined) profileMirror.guidance = diff.guidance
      if (diff.maxPostEditVerifySteps !== undefined) profileMirror.maxPostEditVerifySteps = diff.maxPostEditVerifySteps
      if (diff.maxTotalPostEditVerifySteps !== undefined) profileMirror.maxTotalPostEditVerifySteps = diff.maxTotalPostEditVerifySteps
      if (diff.turbo) {
        const { whitelistHosts: _w, debugLog: _d, ...profileTurbo } = diff.turbo
        if (Object.keys(profileTurbo).length > 0) profileMirror.turbo = profileTurbo
      }
      if (Object.keys(profileMirror).length > 0) {
        diff.profiles = { ...(diff.profiles || {}) }
        for (const pid of ['light', 'standard', 'strict']) {
          diff.profiles[pid] = {
            ...(diff.profiles[pid] || {}),
            ...profileMirror,
            ...(profileMirror.turbo ? { turbo: { ...(diff.profiles[pid]?.turbo || {}), ...profileMirror.turbo } } : {}),
          }
        }
      }
      if (Object.keys(diff).length === 0) {
        setStatus({ kind: 'ok', text: '当前无未保存改动。' })
        return
      }
      save(diff)
    }, [save])

    const onDiscard = useCallback(() => {
      if (!lastSavedRef.current) return
      try {
        const baseline = JSON.parse(lastSavedRef.current)
        setConfig(baseline)
        syncDraftsFromConfig(baseline)
        setStatus({ kind: 'ok', text: '已撤销未保存改动，回到上次保存状态。' })
      } catch { /* noop */ }
    }, [syncDraftsFromConfig])

    const onReset = useCallback(() => {
      if (!defaults || busyRef.current) return
      // eslint-disable-next-line no-unused-vars
      const { activeProfile: _omitted, ...resetPayload } = defaults
      save(resetPayload)
    }, [defaults, save])

    const onOneClickUpdate = useCallback(async () => {
      setUpdatingPlugin(true)
      setStatus({ kind: 'warn', text: '正在下载并预检最新版本，请勿关闭页面…' })
      try {
        const result = await triggerPluginUpdate()
        if (!mountedRef.current) return
        setStatus({
          kind: result.reloadMode === 'hmr' ? 'ok' : 'warn',
          text: result.message || '更新完成',
        })
        await refreshVersion(false)
        if (result.reloadMode === 'hmr') {
          if (reloadTimerRef.current) clearTimeout(reloadTimerRef.current)
          reloadTimerRef.current = setTimeout(() => {
            reloadTimerRef.current = null
            if (!mountedRef.current) return
            const current = configRef.current
            const currentStaged = applyDraftsToConfig(
              current,
              listDraftsRef.current,
              numDraftsRef.current,
              profileIntDraftsRef.current,
            )
            const hasLocalEdits = Boolean(current) && (
              JSON.stringify(currentStaged) !== lastSavedRef.current ||
              Object.keys(fieldErrorsRef.current || {}).length > 0
            )
            readConfig()
              .then((body) => {
                if (!mountedRef.current) return
                setPluginVersion(body.version || '')
                setCapabilities(body.capabilities || null)
                setTurboDiag(body.turbo || null)
                if (!hasLocalEdits) applySnapshot(body)
                else setStatus({ kind: 'warn', text: '热重载已刷新后端能力与版本号，面板未保存改动已保留。' })
              })
              .catch(() => {})
          }, 1800)
        }
      } catch (e) {
        if (mountedRef.current) setStatus({ kind: 'err', text: `更新失败：${e?.message || String(e)}` })
      } finally {
        if (mountedRef.current) setUpdatingPlugin(false)
      }
    }, [applySnapshot, refreshVersion])

    useEffect(() => {
      if (typeof window === 'undefined') return undefined
      const onWinKeyDown = (ev) => {
        if ((ev.ctrlKey || ev.metaKey) && String(ev.key || '').toLowerCase() === 's') {
          const rootEl = rootRef.current
          if (!rootEl || rootEl.offsetParent === null) return
          const active = typeof document !== 'undefined' ? document.activeElement : null
          if (active && active !== document.body && !rootEl.contains(active)) return
          ev.preventDefault()
          if (!busyRef.current) onSave()
        }
      }
      window.addEventListener('keydown', onWinKeyDown)
      return () => window.removeEventListener('keydown', onWinKeyDown)
    }, [onSave])

    const dotPatternKey = useMemo(() => {
      if (busy || updatingPlugin || versionBusy) return 'busy'
      if (status?.kind === 'err' || Object.keys(fieldErrors).length > 0) return 'error'
      if (hasUnsavedChanges) return 'dirty'
      return 'synced'
    }, [busy, updatingPlugin, versionBusy, status, fieldErrors, hasUnsavedChanges])

    if (unreachable) {
      return h('div', { ref: rootRef, className: 'ppg-root', 'data-ppg-surface': surface }, [
        h('div', { key: 'band', className: 'ppg-frame-band', 'aria-hidden': 'true' }, [
          h('span', { key: '1', className: 'ppg-band-seg-1' }),
          h('span', { key: '2', className: 'ppg-band-seg-2' }),
          h('span', { key: '3', className: 'ppg-band-seg-3' }),
        ]),
        h('div', { key: 'head', className: 'ppg-masthead' }, [
          h('span', { key: 'k', className: 'ppg-kicker' }, 'PPG-01 // OFFLINE'),
          h('h2', { key: 't', className: 'ppg-title' }, '计划与节奏守卫'),
          h('p', { key: 'err', className: 'ppg-status-err', role: 'status', 'aria-live': 'polite' },
            status?.text || '无法连接插件后端路由，配置已退回默认内存模式。'),
        ]),
      ])
    }

    if (config === null) {
      return h('div', { ref: rootRef, className: 'ppg-root', 'data-ppg-surface': surface }, [
        h('div', { key: 'band', className: 'ppg-frame-band', 'aria-hidden': 'true' }, [
          h('span', { key: '1', className: 'ppg-band-seg-1' }),
          h('span', { key: '2', className: 'ppg-band-seg-2' }),
          h('span', { key: '3', className: 'ppg-band-seg-3' }),
        ]),
        h('div', { key: 'head', className: 'ppg-masthead' }, [
          h('span', { key: 'k', className: 'ppg-kicker' }, 'PPG-01 // LOADING'),
          h('h2', { key: 't', className: 'ppg-title' }, '计划与节奏守卫'),
          h('p', { key: 'l', className: 'ppg-subtitle' }, '正在读取工程档案与运行遥测…'),
        ]),
      ])
    }

    const activeStop = PROFILE_STOPS.find((s) => s.id === config.activeProfile) || PROFILE_STOPS[1]
    const editingStop = PROFILE_STOPS.find((s) => s.id === editingProfile) || PROFILE_STOPS[1]
    const editingProfData = resolveProfileClient(config, editingStop.id)
    const activeProfData = resolveProfileClient(config, activeStop.id)
    const armedCount = countArmedGates(activeProfData.gates)
    const armedStr = String(armedCount).padStart(2, '0')
    const versionSummary = parseVersionSummary(versionState)
    const turboCfg = config.turbo || {}
    const turboStats = turboDiag?.stats || {}

    const editMaxWorkersKey = `profile.${editingStop.id}.subagents.maxWorkerSubagents`
    const editReviewCountKey = `profile.${editingStop.id}.subagents.reviewSubagentCount`
    const editMaxWorkersVal = profileIntDrafts[editMaxWorkersKey] ?? String(editingProfData.subagents?.maxWorkerSubagents ?? 2)
    const editReviewCountVal = profileIntDrafts[editReviewCountKey] ?? String(editingProfData.subagents?.reviewSubagentCount ?? 1)

    const numVal = (key, fallback) => numDrafts[key] ?? String(fallback)
    const listVal = (key, sourceArr, linesOnly = false) =>
      listDrafts[key] !== undefined ? listDrafts[key] : formatList(sourceArr, linesOnly)

    return h('div', { ref: rootRef, className: 'ppg-root', 'data-ppg-surface': surface }, [
      h('div', { key: 'band', className: 'ppg-frame-band', 'aria-hidden': 'true' }, [
        h('span', { key: '1', className: 'ppg-band-seg-1' }),
        h('span', { key: '2', className: 'ppg-band-seg-2' }),
        h('span', { key: '3', className: 'ppg-band-seg-3' }),
      ]),

      // —— 页眉档案区 ——
      h('header', { key: 'masthead', className: 'ppg-masthead ppg-reveal', style: { '--ppg-i': 0 } }, [
        h('span', { key: 'ctl', className: 'ppg-corner-tl', 'aria-hidden': 'true' }),
        h('span', { key: 'cbr', className: 'ppg-corner-br', 'aria-hidden': 'true' }),
        h('div', { key: 'grid', className: 'ppg-masthead-grid' }, [
          h('div', { key: 'left', className: 'ppg-masthead-left' }, [
            h('div', { key: 'kr', className: 'ppg-kicker-row' }, [
              h('span', { key: 'k', className: 'ppg-kicker' }, 'PPG-01 // PACE CONTROL DOSSIER'),
              h('span', { key: 'dots', className: 'ppg-dot-screen', 'aria-hidden': 'true' },
                DOT_MATRIX_PATTERNS[dotPatternKey].map((on, idx) =>
                  h('span', { key: idx, className: on ? 'ppg-dot-cell ppg-dot-cell-on' : 'ppg-dot-cell' }),
                )),
            ]),
            h('div', { key: 'tr', className: 'ppg-title-row' }, [
              h('span', { key: 'tick', className: 'ppg-title-tick', 'aria-hidden': 'true' }),
              h('h2', { key: 't', className: 'ppg-title' }, '计划与节奏守卫'),
            ]),
            h('p', { key: 'sub', className: 'ppg-subtitle' },
              '五道同步闸门（A–E）、子代理并行配额与 Turbo KV-Cache 改写台。所有保存即刻热更新，无需重启宿主。'),
          ]),
          h('div', { key: 'right', className: 'ppg-masthead-right' }, [
            h('div', { key: 'readout', className: 'ppg-readout-cluster' }, [
              h('div', { key: 'g', className: 'ppg-readout-block' }, [
                h('span', { key: 'gl', className: 'ppg-readout-label' }, 'ARMED GATES'),
                h('span', { key: 'gf', className: 'ppg-fraction' }, [
                  h('span', { key: 'n', className: 'ppg-fraction-num' }, armedStr),
                  h('span', { key: 'd', className: 'ppg-fraction-den' }, '/ 05'),
                ]),
              ]),
              h('div', { key: 'p', className: 'ppg-readout-block', style: { borderLeft: '1px solid var(--ppg-rule)', paddingLeft: '12px' } }, [
                h('span', { key: 'pl', className: 'ppg-readout-label' }, 'ACTIVE TIER'),
                h('span', { key: 'pv', className: 'ppg-fraction' }, [
                  h('span', { key: 'n', className: 'ppg-fraction-num' }, activeStop.code),
                  h('span', { key: 'd', className: 'ppg-fraction-den' }, activeStop.enTag),
                ]),
              ]),
            ]),
            h('div', { key: 'surf', className: 'ppg-surface-switch', role: 'group', 'aria-label': '面板基底外观' },
              SURFACE_MODES.map((m) =>
                h('button', {
                  key: m.id,
                  type: 'button',
                  className: 'ppg-surface-btn',
                  'aria-pressed': surfacePref === m.id ? 'true' : 'false',
                  onClick: () => selectSurfacePref(m.id),
                }, m.label),
              )),
          ]),
        ]),

        // —— 版本与一键更新轨道 ——
        h('div', { key: 'ver', className: 'ppg-version-rail' }, [
          h('div', { key: 'vi', className: 'ppg-version-info' }, [
            h('span', { key: 'cur', className: 'ppg-tag' }, `VER v${versionState?.runningVersion || pluginVersion || '1.3.0'}`),
            h('span', {
              key: 'st',
              className: versionSummary.tone === 'teal'
                ? 'ppg-tag ppg-tag-teal'
                : versionSummary.tone === 'readout'
                  ? 'ppg-tag ppg-tag-readout'
                  : 'ppg-tag',
            }, versionSummary.label),
            versionState?.latestVersion
              ? h('span', { key: 'lat', className: 'ppg-hint', style: { fontFamily: 'var(--ppg-font-mono)' } },
                  `UPSTREAM v${versionState.latestVersion}${versionState.installMode ? ` · ${versionState.installMode.toUpperCase()}` : ''}`)
              : null,
            versionState?.error
              ? h('span', { key: 'verr', className: 'ppg-field-err' }, versionState.error)
              : null,
          ]),
          h('div', { key: 'va', className: 'ppg-version-actions' }, [
            h('button', {
              key: 'chk',
              type: 'button',
              className: 'ppg-btn',
              disabled: versionBusy || updatingPlugin,
              onClick: () => refreshVersion(true),
            }, [
              Icon(React, 'update', 14),
              h('span', { key: 't' }, versionBusy ? '检测中…' : '检查更新'),
            ]),
            versionState?.status === 'update-available' || versionState?.status === 'pending-reload'
              ? h('button', {
                  key: 'upd',
                  type: 'button',
                  className: 'ppg-btn ppg-btn-solid',
                  disabled: updatingPlugin || versionBusy,
                  onClick: onOneClickUpdate,
                }, updatingPlugin ? '更新中…' : versionState?.status === 'pending-reload' ? '立即重载生效' : '一键更新')
              : null,
          ]),
        ]),
      ]),

      // —— 01 节奏档位阵列 ——
      h('section', { key: 'tiers', className: 'ppg-section ppg-reveal', style: { '--ppg-i': 1 } }, [
        h('div', { key: 'sh', className: 'ppg-section-head' }, [
          h('h3', { key: 't', className: 'ppg-section-title' }, '01 // 节奏档位阵列 · PACE PROFILES'),
          h('span', { key: 'n', className: 'ppg-section-note' }, '点击卡片查看/编辑该档参数；输入框左下角胶囊或右侧按钮可即时切换生效档位'),
        ]),
        h('div', { key: 'grid', className: 'ppg-tier-grid' }, PROFILE_STOPS.map((stop) => {
          const isEditing = editingStop.id === stop.id
          const isActive = config.activeProfile === stop.id
          const prof = resolveProfileClient(config, stop.id)
          const profErrCount = Object.keys(fieldErrors).filter((k) => k.startsWith(`profile.${stop.id}.`)).length
          return h('div', {
            key: stop.id,
            className: 'ppg-tier-card',
            'data-editing': isEditing ? 'true' : 'false',
            'data-active': isActive ? 'true' : 'false',
          }, [
            h('span', { key: 'tick', className: 'ppg-tier-tick', 'aria-hidden': 'true' }),
            h('button', {
              key: 'sel',
              type: 'button',
              className: 'ppg-tier-select',
              'aria-pressed': isEditing ? 'true' : 'false',
              onClick: () => setEditingProfile(stop.id),
            }, [
              h('div', { key: 'top', className: 'ppg-tier-top' }, [
                h('span', { key: 'code', className: 'ppg-tier-code' }, [
                  Icon(React, stop.icon, 14),
                  h('span', { key: 'txt' }, `${stop.code} · ${stop.enTag}`),
                ]),
                profErrCount > 0
                  ? h('span', { key: 'ec', className: 'ppg-tag ppg-tag-warn' }, `${profErrCount} 项待修`)
                  : isEditing
                    ? h('span', { key: 'ed', className: 'ppg-tag' }, '编辑中')
                    : null,
              ]),
              h('span', { key: 'nm', className: 'ppg-tier-name' }, stop.fullTitle),
              h('span', { key: 'ds', className: 'ppg-tier-desc' }, stop.tagline),
              h('div', { key: 'tel', className: 'ppg-tier-telemetry' }, [
                h('span', { key: 'cells', className: 'ppg-cell-strip', 'aria-label': `已启用 ${countArmedGates(prof.gates)} 道闸门` },
                  GATE_DEFS.map((gd) =>
                    h('span', {
                      key: gd.key,
                      className: prof.gates?.[gd.key] ? 'ppg-cell-sq ppg-cell-sq-on' : 'ppg-cell-sq',
                      title: `${gd.code}: ${prof.gates?.[gd.key] ? 'ON' : 'OFF'}`,
                    }),
                  )),
                h('span', { key: 'meta', className: 'ppg-hint', style: { fontFamily: 'var(--ppg-font-mono)' } },
                  `W${prof.subagents?.maxWorkerSubagents ?? 0}·R${prof.subagents?.reviewSubagentCount ?? 0}·${prof.reviewTier}`),
              ]),
            ]),
            h('div', { key: 'foot', className: 'ppg-tier-footer' }, [
              isActive
                ? h('span', { key: 'act', className: 'ppg-tier-status' }, [
                    h('span', { key: 'sq', className: 'ppg-square-mark', 'aria-hidden': 'true' }),
                    h('span', { key: 'tx' }, '当前生效'),
                  ])
                : h('span', { key: 'idle', className: 'ppg-hint' }, '待命档位'),
              !isActive
                ? h('button', {
                    key: 'btn',
                    type: 'button',
                    className: 'ppg-btn',
                    disabled: busy,
                    onClick: () => activateProfileOnly(stop.id),
                  }, '启用此档')
                : null,
            ]),
          ])
        })),
      ]),

      // —— 02 当前编辑档位参数 ——
      h('section', { key: 'editor', className: 'ppg-section ppg-reveal', style: { '--ppg-i': 2 } }, [
        h('div', { key: 'sh', className: 'ppg-section-head' }, [
          h('h3', { key: 't', className: 'ppg-section-title' }, `02 // 档位参数配置 · ${editingStop.code} ${editingStop.enTag}`),
          h('span', { key: 'n', className: 'ppg-section-note' }, '开关与选择器修改后点击底部「保存生效」写入配置'),
        ]),
        h('div', { key: 'box', className: 'ppg-panel-box' }, [
          h('div', { key: 'bar', className: 'ppg-panel-bar' }, [
            h('div', { key: 'bt', className: 'ppg-panel-bar-title' }, [
              Icon(React, editingStop.icon, 16),
              h('span', { key: 's' }, editingStop.fullTitle),
              config.activeProfile === editingStop.id
                ? h('span', { key: 'a', className: 'ppg-tag ppg-tag-teal' }, '运行中')
                : null,
            ]),
            config.activeProfile !== editingStop.id
              ? h('button', {
                  key: 'sw',
                  type: 'button',
                  className: 'ppg-btn',
                  disabled: busy,
                  onClick: () => activateProfileOnly(editingStop.id),
                }, '立即切换为此档')
              : null,
          ]),

          // 五道同步闸门矩阵
          h('div', { key: 'gates', className: 'ppg-gates-grid' }, GATE_DEFS.map((gd) => {
            const inputId = `ppg-${editingStop.id}-gate-${gd.key}`
            const checked = Boolean(editingProfData.gates?.[gd.key])
            return h('div', { key: gd.key, className: 'ppg-gate-row' }, [
              h('div', { key: 'm', className: 'ppg-gate-meta' }, [
                h('label', { key: 'l', className: 'ppg-gate-label', htmlFor: inputId }, [
                  h('span', {
                    key: 'c',
                    className: checked ? 'ppg-gate-code ppg-gate-code-on' : 'ppg-gate-code',
                  }, gd.code),
                  h('span', { key: 't' }, gd.title),
                ]),
                h('span', { key: 'h', className: 'ppg-hint' }, gd.hint),
              ]),
              h('input', {
                key: 'sw',
                id: inputId,
                type: 'checkbox',
                role: 'switch',
                className: 'ppg-switch',
                checked,
                'aria-label': `${gd.code} ${gd.title}`,
                onChange: (ev) => updateProfileField(editingStop.id, 'gates', gd.key, Boolean(ev.target.checked)),
              }),
            ])
          })),

          // 子代理与审查强度
          h('div', { key: 'sub', className: 'ppg-form-grid' }, [
            StepperIntField(React, {
              id: `ppg-${editingStop.id}-max-workers`,
              label: '主会话执行子代理上限',
              value: editMaxWorkersVal,
              min: DEFAULT_FALLBACK_LIMITS.maxWorkerSubagents.min,
              max: DEFAULT_FALLBACK_LIMITS.maxWorkerSubagents.max,
              zeroTag: '0 = 禁止派生',
              hint: '单轮最多可并行的执行类子代理个数（0–8）。',
              error: fieldErrors[editMaxWorkersKey],
              onChangeValue: (val) => updateProfileInt(
                editingStop.id, 'subagents', 'maxWorkerSubagents', val,
                DEFAULT_FALLBACK_LIMITS.maxWorkerSubagents.min,
                DEFAULT_FALLBACK_LIMITS.maxWorkerSubagents.max,
              ),
            }),
            StepperIntField(React, {
              id: `ppg-${editingStop.id}-review-count`,
              label: '只读审查子代理人数',
              value: editReviewCountVal,
              min: DEFAULT_FALLBACK_LIMITS.reviewSubagentCount.min,
              max: DEFAULT_FALLBACK_LIMITS.reviewSubagentCount.max,
              zeroTag: '0 = 关闭派审',
              hint: '收工前派出的独立只读证伪子代理个数（0–4）。',
              error: fieldErrors[editReviewCountKey],
              onChangeValue: (val) => updateProfileInt(
                editingStop.id, 'subagents', 'reviewSubagentCount', val,
                DEFAULT_FALLBACK_LIMITS.reviewSubagentCount.min,
                DEFAULT_FALLBACK_LIMITS.reviewSubagentCount.max,
              ),
            }),
            h('div', { key: 'rt', className: 'ppg-field-row' }, [
              h('span', { key: 'l', id: 'ppg-lbl-review-tier', className: 'ppg-field-label' }, '只读证伪审查强度'),
              h('div', { key: 'g', className: 'ppg-seg-group', role: 'group', 'aria-labelledby': 'ppg-lbl-review-tier' },
                REVIEW_TIER_OPTIONS.map((opt) =>
                  h('button', {
                    key: opt.value,
                    type: 'button',
                    className: 'ppg-seg-btn',
                    'aria-pressed': editingProfData.reviewTier === opt.value ? 'true' : 'false',
                    onClick: () => updateProfileField(editingStop.id, 'reviewTier', null, opt.value),
                  }, opt.label),
                )),
              h('span', { key: 'h', className: 'ppg-hint' }, 'L1 快速自查 / L2 中档证伪 / L3 严格对抗。'),
            ]),
            h('div', { key: 'gm', className: 'ppg-field-row' }, [
              h('span', { key: 'l', id: 'ppg-lbl-guidance-mode', className: 'ppg-field-label' }, '静态引导语气'),
              h('div', { key: 'g', className: 'ppg-seg-group', role: 'group', 'aria-labelledby': 'ppg-lbl-guidance-mode' },
                GUIDANCE_MODE_OPTIONS.map((opt) =>
                  h('button', {
                    key: opt.value,
                    type: 'button',
                    className: 'ppg-seg-btn',
                    'aria-pressed': editingProfData.guidanceMode === opt.value ? 'true' : 'false',
                    onClick: () => updateProfileField(editingStop.id, 'guidanceMode', null, opt.value),
                  }, opt.shortLabel),
                )),
              h('span', { key: 'h', className: 'ppg-hint' }, '注入系统提示词中的节奏守则详细程度。'),
            ]),
          ]),
        ]),
      ]),

      // —— 03 Turbo 请求级协议改写器 ——
      h('section', { key: 'turbo', className: 'ppg-section ppg-reveal', style: { '--ppg-i': 3 } }, [
        h('div', { key: 'sh', className: 'ppg-section-head' }, [
          h('h3', { key: 't', className: 'ppg-section-title' }, '03 // TURBO KV-CACHE 协议改写器'),
          h('span', { key: 'n', className: 'ppg-section-note' }, '拦截白名单出站请求；遇 HTTP 400 / 422 自动回退原始请求体'),
        ]),
        h('div', { key: 'box', className: 'ppg-panel-box' }, [
          h('div', { key: 'tel', className: 'ppg-telemetry-strip' }, [
            h('div', { key: 'c1', className: 'ppg-telemetry-cell' }, [
              h('span', { key: 'l', className: 'ppg-readout-label' }, 'REWRITES'),
              h('span', { key: 'v', className: 'ppg-telemetry-val' }, String(turboStats.rewrittenCalls ?? 0)),
            ]),
            h('div', { key: 'c2', className: 'ppg-telemetry-cell' }, [
              h('span', { key: 'l', className: 'ppg-readout-label' }, 'FALLBACKS'),
              h('span', { key: 'v', className: 'ppg-telemetry-val' }, String(turboStats.fallbackCount ?? 0)),
            ]),
            h('div', { key: 'c3', className: 'ppg-telemetry-cell' }, [
              h('span', { key: 'l', className: 'ppg-readout-label' }, 'SKIPPED'),
              h('span', { key: 'v', className: 'ppg-telemetry-val' }, String(turboStats.skippedWorkloadCalls ?? 0)),
            ]),
            h('div', { key: 'c4', className: 'ppg-telemetry-cell' }, [
              h('span', { key: 'l', className: 'ppg-readout-label' }, 'SESSIONS'),
              h('span', { key: 'v', className: 'ppg-telemetry-val' }, String(turboDiag?.trackedSessions ?? 0)),
            ]),
          ]),
          h('div', { key: 'rows', className: 'ppg-form-grid' }, [
            h('div', { key: 'en', className: 'ppg-gate-row', style: { border: '1px solid var(--ppg-rule)' } }, [
              h('div', { key: 'm', className: 'ppg-gate-meta' }, [
                h('label', { key: 'l', className: 'ppg-gate-label', htmlFor: 'ppg-turbo-enabled' }, '启用 Turbo 协议改写'),
                h('span', { key: 'h', className: 'ppg-hint' }, '开启后自动挂接白名单 LLM HTTP 请求并维护会话状态。'),
              ]),
              h('input', {
                key: 'sw',
                id: 'ppg-turbo-enabled',
                type: 'checkbox',
                role: 'switch',
                className: 'ppg-switch',
                checked: Boolean(turboCfg.enabled),
                onChange: (ev) => setConfig((prev) => ({
                  ...prev,
                  turbo: { ...(prev.turbo || {}), enabled: Boolean(ev.target.checked) },
                })),
              }),
            ]),
            h('div', { key: 'dbg', className: 'ppg-gate-row', style: { border: '1px solid var(--ppg-rule)' } }, [
              h('div', { key: 'm', className: 'ppg-gate-meta' }, [
                h('label', { key: 'l', className: 'ppg-gate-label', htmlFor: 'ppg-turbo-debug' }, '写入诊断日志 (turbo.log)'),
                h('span', { key: 'h', className: 'ppg-hint' }, '开启后记录改写与跳过诊断日志，超 512 KB 自动轮转。'),
              ]),
              h('input', {
                key: 'sw',
                id: 'ppg-turbo-debug',
                type: 'checkbox',
                role: 'switch',
                className: 'ppg-switch',
                checked: Boolean(turboCfg.debugLog),
                onChange: (ev) => setConfig((prev) => ({
                  ...prev,
                  turbo: { ...(prev.turbo || {}), debugLog: Boolean(ev.target.checked) },
                })),
              }),
            ]),
            h('div', { key: 'fpm', className: 'ppg-field-row' }, [
              h('label', { key: 'l', className: 'ppg-field-label', htmlFor: 'ppg-turbo-fpm' }, '强制定盘模式 (forcePlanMode)'),
              h('select', {
                key: 's',
                id: 'ppg-turbo-fpm',
                className: 'ppg-select',
                value: turboCfg.forcePlanMode || 'off',
                onChange: (ev) => setConfig((prev) => ({
                  ...prev,
                  turbo: { ...(prev.turbo || {}), forcePlanMode: ev.target.value },
                })),
              }, FORCE_PLAN_MODE_OPTIONS.map((o) => h('option', { key: o.value, value: o.value }, o.label))),
              h('span', { key: 'h', className: 'ppg-hint' }, '仅对非只读且具工作量的写改请求生效。'),
            ]),
            h('div', { key: 'fpe', className: 'ppg-field-row' }, [
              h('label', { key: 'l', className: 'ppg-field-label', htmlFor: 'ppg-turbo-fpe' }, '定盘步思考强度 (forcePlanEffort)'),
              h('select', {
                key: 's',
                id: 'ppg-turbo-fpe',
                className: 'ppg-select',
                value: turboCfg.forcePlanEffort || 'keep',
                onChange: (ev) => setConfig((prev) => ({
                  ...prev,
                  turbo: { ...(prev.turbo || {}), forcePlanEffort: ev.target.value },
                })),
              }, FORCE_PLAN_EFFORT_OPTIONS.map((o) => h('option', { key: o.value, value: o.value }, o.label))),
              h('span', { key: 'h', className: 'ppg-hint' }, 'keep 保留前缀缓存；low 可降低首步定盘延迟。'),
            ]),
            StepperIntField(React, {
              id: 'ppg-turbo-rev-anchor',
              label: '只读审查收敛提醒间隔 (reviewAnchorEveryN)',
              value: numVal('turbo.reviewAnchorEveryN', turboCfg.reviewAnchorEveryN ?? 4),
              min: DEFAULT_FALLBACK_LIMITS.reviewAnchorEveryN.min,
              max: DEFAULT_FALLBACK_LIMITS.reviewAnchorEveryN.max,
              zeroTag: '0 = 关闭',
              hint: '只读审查会话每满 N 步注入一次证伪收敛提醒。',
              error: fieldErrors['turbo.reviewAnchorEveryN'],
              onChangeValue: (val) => updateNumber('turbo.reviewAnchorEveryN', val, 0, 50, true),
            }),
            StepperIntField(React, {
              id: 'ppg-turbo-per-anchor',
              label: '常规长会话周期锚点 (periodicAnchorEveryN)',
              value: numVal('turbo.periodicAnchorEveryN', turboCfg.periodicAnchorEveryN ?? 0),
              min: DEFAULT_FALLBACK_LIMITS.periodicAnchorEveryN.min,
              max: DEFAULT_FALLBACK_LIMITS.periodicAnchorEveryN.max,
              zeroTag: '0 = 关闭',
              hint: '常规会话每 N 步插入一次低成本节奏提醒。',
              error: fieldErrors['turbo.periodicAnchorEveryN'],
              onChangeValue: (val) => updateNumber('turbo.periodicAnchorEveryN', val, 0, 50, true),
            }),
          ]),
        ]),
      ]),

      // —— 04–06 工程折叠面板（默认全部折叠，summary 内不含标题标签） ——
      h('section', { key: 'accordions', className: 'ppg-section ppg-reveal', style: { '--ppg-i': 4 } }, [
        h('details', { key: 'd1', className: 'ppg-details' }, [
          h('summary', { key: 's', className: 'ppg-summary' }, [
            h('span', { key: 't' }, '04 // 全局节奏阈值与引导开关'),
            h('span', { key: 'c', className: 'ppg-chevron' }, Icon(React, 'chevron', 14)),
          ]),
          h('div', { key: 'b', className: 'ppg-details-body' }, [
            h('div', { key: 'sws', className: 'ppg-form-grid' }, [
              h('div', { key: 'en', className: 'ppg-gate-row', style: { border: '1px solid var(--ppg-rule)' } }, [
                h('div', { key: 'm', className: 'ppg-gate-meta' }, [
                  h('label', { key: 'l', className: 'ppg-gate-label', htmlFor: 'ppg-global-enabled' }, '启用插件总闸'),
                  h('span', { key: 'h', className: 'ppg-hint' }, '关闭后所有五道同步闸门与节奏干预立即放行。'),
                ]),
                h('input', {
                  key: 'sw',
                  id: 'ppg-global-enabled',
                  type: 'checkbox',
                  role: 'switch',
                  className: 'ppg-switch',
                  checked: config.enabled !== false,
                  onChange: (ev) => setConfig((prev) => ({ ...prev, enabled: Boolean(ev.target.checked) })),
                }),
              ]),
              h('div', { key: 'gd', className: 'ppg-gate-row', style: { border: '1px solid var(--ppg-rule)' } }, [
                h('div', { key: 'm', className: 'ppg-gate-meta' }, [
                  h('label', { key: 'l', className: 'ppg-gate-label', htmlFor: 'ppg-global-guidance' }, '注入静态节奏引导'),
                  h('span', { key: 'h', className: 'ppg-hint' }, '向 systemPrompt 注册规则分段。'),
                ]),
                h('input', {
                  key: 'sw',
                  id: 'ppg-global-guidance',
                  type: 'checkbox',
                  role: 'switch',
                  className: 'ppg-switch',
                  checked: Boolean(config.guidance),
                  onChange: (ev) => setConfig((prev) => ({ ...prev, guidance: Boolean(ev.target.checked) })),
                }),
              ]),
            ]),
            h('div', { key: 'nums', className: 'ppg-form-grid' }, [
              StepperIntField(React, {
                id: 'ppg-max-script-writes',
                label: '同文件连续盲改硬拦阈值',
                value: numVal('maxScriptWrites', config.maxScriptWrites),
                min: DEFAULT_FALLBACK_LIMITS.maxScriptWrites.min,
                max: DEFAULT_FALLBACK_LIMITS.maxScriptWrites.max,
                hint: '连续写改同一文件达到该次数且未跑验证时触发闸门 C。',
                error: fieldErrors.maxScriptWrites,
                onChangeValue: (val) => updateNumber('maxScriptWrites', val, 1, 50, true),
              }),
              StepperIntField(React, {
                id: 'ppg-post-verify-steps',
                label: '单轮改码后验证步数上限',
                value: numVal('maxPostEditVerifySteps', config.maxPostEditVerifySteps),
                min: DEFAULT_FALLBACK_LIMITS.maxPostEditVerifySteps.min,
                max: DEFAULT_FALLBACK_LIMITS.maxPostEditVerifySteps.max,
                zeroTag: '0 = 不限',
                hint: '单轮改码后允许连续执行的验证命令上限。',
                error: fieldErrors.maxPostEditVerifySteps,
                onChangeValue: (val) => updateNumber('maxPostEditVerifySteps', val, 0, 20, true),
              }),
              StepperIntField(React, {
                id: 'ppg-total-verify-steps',
                label: '本阶段累计改码后验证上限',
                value: numVal('maxTotalPostEditVerifySteps', config.maxTotalPostEditVerifySteps),
                min: DEFAULT_FALLBACK_LIMITS.maxTotalPostEditVerifySteps.min,
                max: DEFAULT_FALLBACK_LIMITS.maxTotalPostEditVerifySteps.max,
                zeroTag: '0 = 不限',
                hint: '同阶段累计验证步数超限即熔断；重新定盘刷新预算。',
                error: fieldErrors.maxTotalPostEditVerifySteps,
                onChangeValue: (val) => updateNumber('maxTotalPostEditVerifySteps', val, 0, 50, true),
              }),
              StepperIntField(React, {
                id: 'ppg-cmd-failures',
                label: '连续命令失败降噪阈值',
                value: numVal('cmdFailureTimes', config.cmdFailureTimes),
                min: DEFAULT_FALLBACK_LIMITS.cmdFailureTimes.min,
                max: DEFAULT_FALLBACK_LIMITS.cmdFailureTimes.max,
                hint: '连续非环境噪音命令失败达到该次数时提醒换路径。',
                error: fieldErrors.cmdFailureTimes,
                onChangeValue: (val) => updateNumber('cmdFailureTimes', val, 2, 20, true),
              }),
            ]),
          ]),
        ]),

        h('details', { key: 'd2', className: 'ppg-details' }, [
          h('summary', { key: 's', className: 'ppg-summary' }, [
            h('span', { key: 't' }, '05 // 工具集合、主机白名单与环境噪音正则'),
            h('span', { key: 'c', className: 'ppg-chevron' }, Icon(React, 'chevron', 14)),
          ]),
          h('div', { key: 'b', className: 'ppg-details-body' }, [
            h('div', { key: 'g', className: 'ppg-form-grid' }, [
              h('div', { key: 'em', className: 'ppg-field-row' }, [
                h('label', { key: 'l', className: 'ppg-field-label', htmlFor: 'ppg-extra-mutate' }, '额外写改工具名（逗号或换行分隔）'),
                h('textarea', {
                  key: 'ta',
                  id: 'ppg-extra-mutate',
                  className: 'ppg-textarea',
                  value: listVal('extraMutate', config.toolsets?.extraMutate),
                  onChange: (ev) => {
                    const v = ev.target.value
                    setListDrafts((prev) => ({ ...prev, extraMutate: v }))
                  },
                }),
              ]),
              h('div', { key: 'es', className: 'ppg-field-row' }, [
                h('label', { key: 'l', className: 'ppg-field-label', htmlFor: 'ppg-extra-shell' }, '额外 Shell 工具名（逗号或换行分隔）'),
                h('textarea', {
                  key: 'ta',
                  id: 'ppg-extra-shell',
                  className: 'ppg-textarea',
                  value: listVal('extraShell', config.toolsets?.extraShell),
                  onChange: (ev) => {
                    const v = ev.target.value
                    setListDrafts((prev) => ({ ...prev, extraShell: v }))
                  },
                }),
              ]),
              h('div', { key: 'wh', className: 'ppg-field-row' }, [
                h('label', { key: 'l', className: 'ppg-field-label', htmlFor: 'ppg-whitelist-hosts' }, 'Turbo 主机白名单（逗号或换行分隔）'),
                h('textarea', {
                  key: 'ta',
                  id: 'ppg-whitelist-hosts',
                  className: 'ppg-textarea',
                  value: listVal('whitelistHosts', turboCfg.whitelistHosts),
                  onChange: (ev) => {
                    const v = ev.target.value
                    setListDrafts((prev) => ({ ...prev, whitelistHosts: v }))
                  },
                }),
              ]),
              h('div', { key: 'enp', className: 'ppg-field-row' }, [
                h('label', { key: 'l', className: 'ppg-field-label', htmlFor: 'ppg-env-noise' }, '环境噪音正则（每行一条，保留逗号）'),
                h('textarea', {
                  key: 'ta',
                  id: 'ppg-env-noise',
                  className: 'ppg-textarea',
                  value: listVal('envNoisePatterns', config.envNoisePatterns, true),
                  onChange: (ev) => {
                    const v = ev.target.value
                    setListDrafts((prev) => ({ ...prev, envNoisePatterns: v }))
                  },
                }),
                h('span', { key: 'h', className: 'ppg-hint' }, '每行一条合法 JS 正则（如 a{1,2}）；最多 50 条，每条不超过 200 字符。'),
              ]),
            ]),
          ]),
        ]),

        h('details', { key: 'd3', className: 'ppg-details' }, [
          h('summary', { key: 's', className: 'ppg-summary' }, [
            h('span', { key: 't' }, '06 // 宿主能力矩阵与实时诊断快照'),
            h('span', { key: 'c', className: 'ppg-chevron' }, Icon(React, 'chevron', 14)),
          ]),
          h('div', { key: 'b', className: 'ppg-details-body' }, [
            h('div', { key: 'caps', className: 'ppg-kicker-row' }, [
              h('span', { key: 'c1', className: capabilities?.guard ? 'ppg-tag ppg-tag-teal' : 'ppg-tag ppg-tag-warn' },
                `GUARD: ${capabilities?.guard ? 'OK' : 'MISSING'}`),
              h('span', { key: 'c2', className: capabilities?.section ? 'ppg-tag ppg-tag-teal' : 'ppg-tag ppg-tag-warn' },
                `SECTION: ${capabilities?.section ? 'OK' : 'DEGRADED'}`),
              h('span', { key: 'c3', className: capabilities?.httpRoute ? 'ppg-tag ppg-tag-teal' : 'ppg-tag ppg-tag-warn' },
                `HTTP: ${capabilities?.httpRoute ? 'OK' : 'MISSING'}`),
              skillInfo?.name ? h('span', { key: 'sk', className: 'ppg-tag' }, `SKILL: ${skillInfo.name}`) : null,
              missing.length > 0 ? h('span', { key: 'ms', className: 'ppg-tag ppg-tag-warn' }, `缺失: ${missing.join(', ')}`) : null,
            ]),
            h('pre', { key: 'pre', className: 'ppg-pre' }, JSON.stringify({
              lastSeenHost: turboDiag?.lastSeenHost || null,
              stats: turboStats,
              lastFallback: turboDiag?.lastFallback || null,
            }, null, 2)),
            h('div', { key: 'ref' }, [
              h('button', {
                key: 'rb',
                type: 'button',
                className: 'ppg-btn',
                disabled: busy,
                onClick: () => {
                  readConfig()
                    .then((body) => {
                      if (!mountedRef.current) return
                      setTurboDiag(body.turbo || null)
                      setCapabilities(body.capabilities || null)
                      setStatus({ kind: 'ok', text: '已刷新运行期诊断快照。' })
                    })
                    .catch((e) => {
                      if (mountedRef.current) setStatus({ kind: 'err', text: `刷新失败：${e.message}` })
                    })
                },
              }, [Icon(React, 'radar', 14), h('span', { key: 't' }, '刷新诊断快照')]),
            ]),
          ]),
        ]),
      ]),

      // —— 底部粘性命令栏（唯一集中 live region） ——
      h('footer', { key: 'bar', className: 'ppg-sticky-bar' }, [
        h('div', { key: 'st', className: 'ppg-status-line', role: 'status', 'aria-live': 'polite' }, [
          hasUnsavedChanges
            ? h('span', { key: 'dot', className: 'ppg-tag ppg-tag-readout' }, '■ 未保存改动')
            : h('span', { key: 'ok', className: 'ppg-tag ppg-tag-teal' }, '■ 已同步'),
          h('span', {
            key: 'msg',
            className: status?.kind === 'err'
              ? 'ppg-status-err'
              : status?.kind === 'ok'
                ? 'ppg-status-ok'
                : status?.kind === 'warn'
                  ? 'ppg-status-warn'
                  : '',
          }, status?.text || '支持 Ctrl+S 快捷保存'),
        ]),
        h('div', { key: 'acts', className: 'ppg-bar-actions' }, [
          hasUnsavedChanges
            ? h('button', {
                key: 'disc',
                type: 'button',
                className: 'ppg-btn',
                disabled: busy,
                onClick: onDiscard,
              }, '撤销改动')
            : null,
          h('button', {
            key: 'rst',
            type: 'button',
            className: 'ppg-btn',
            disabled: busy,
            onClick: onReset,
          }, '恢复默认'),
          h('button', {
            key: 'save',
            type: 'button',
            className: 'ppg-btn ppg-btn-solid',
            disabled: busy,
            onClick: onSave,
          }, busy ? '保存中…' : '保存生效'),
        ]),
      ]),
    ])
  }

  return ConfigPanel
}

const SPARK_VECTORS = [
  { dx: '-18px', dy: '-16px', rot: '-45deg', wide: false, delay: '0ms' },
  { dx: '-6px', dy: '-22px', rot: '25deg', wide: true, delay: '20ms' },
  { dx: '12px', dy: '-20px', rot: '-20deg', wide: false, delay: '10ms' },
  { dx: '22px', dy: '-12px', rot: '55deg', wide: true, delay: '30ms' },
  { dx: '-14px', dy: '14px', rot: '35deg', wide: false, delay: '15ms' },
  { dx: '16px', dy: '16px', rot: '-60deg', wide: true, delay: '25ms' },
  { dx: '0px', dy: '-24px', rot: '90deg', wide: false, delay: '35ms' },
]

function magneticThumbPct(r) {
  const slot = Math.min(2, Math.max(0, Math.floor(r * 3)))
  const nearestCenter = (slot + 0.5) / 3
  const delta = r - nearestCenter
  const pull = Math.sin(delta * Math.PI * 6) * 0.028
  return Math.max(0, Math.min(200, (r - pull) * 300 - 50))
}

function createProfileCapsule(React, ReactDOM) {
  const { useState, useEffect, useCallback, useRef } = React
  const h = React.createElement

  function ProfileCapsule() {
    const { surface } = useDossierSurface(React)
    const [activeId, setActiveId] = useState('standard')
    const [fullConfig, setFullConfig] = useState(null)
    const [loadFailed, setLoadFailed] = useState(false)
    const [saving, setSaving] = useState(false)
    const [hovered, setHovered] = useState(false)
    const [focused, setFocused] = useState(false)
    const [pressed, setPressed] = useState(false)
    const [sfxEnabled, setSfxEnabled] = useState(readCapsuleSfxPref)
    const [helpHover, setHelpHover] = useState(false)
    const [helpFocused, setHelpFocused] = useState(false)
    const [helpPinned, setHelpPinned] = useState(false)
    const [dragRatio, setDragRatio] = useState(null)
    const [popPos, setPopPos] = useState(null)
    const [vignette, setVignette] = useState(null)
    const [fxState, setFxState] = useState({
      tick: 0,
      tierId: 'standard',
      accent: 'archive',
      dir: 'tap',
      stopIdx: 1,
      combo: 0,
      sameTap: false,
    })

    const wrapRef = useRef(null)
    const popRef = useRef(null)
    // 宿主输入栏祖先若带 transform/filter/contain，position: fixed 的包含块会变成该祖先而非视口，
    // 导致浮层整体偏移。用一个同样 fixed 在 left:0/bottom:0 的零尺寸探针实测包含块原点并补偿。
    const cbProbeRef = useRef(null)
    const readFixedOrigin = () => {
      const winH = typeof window !== 'undefined' ? (window.innerHeight || 800) : 800
      const pr = cbProbeRef.current?.getBoundingClientRect?.()
      if (!pr || !Number.isFinite(pr.left) || !Number.isFinite(pr.bottom)) return { left: 0, bottom: winH }
      return { left: pr.left, bottom: pr.bottom }
    }
    const helpBtnRef = useRef(null)
    const helpSheetRef = useRef(null)
    const committedIdRef = useRef('standard')
    const inFlightRef = useRef(false)
    const pendingIdRef = useRef(null)
    const dragStateRef = useRef(null)
    const hoverLeaveTimerRef = useRef(null)
    const helpLeaveTimerRef = useRef(null)
    const commitTimerRef = useRef(null)
    const comboTimerRef = useRef(null)
    const vignetteTimerRef = useRef(null)
    const comboCountRef = useRef(0)
    const sfxEnabledRef = useRef(sfxEnabled)
    const lastDragIdxRef = useRef(1)
    const mountedRef = useRef(true)
    const instanceIdRef = useRef(`capsule-${Math.random().toString(36).slice(2)}`)

    useEffect(() => {
      sfxEnabledRef.current = sfxEnabled
    }, [sfxEnabled])

    const updatePopPosition = useCallback(() => {
      const el = wrapRef.current
      if (!el || typeof window === 'undefined') return
      const rect = el.getBoundingClientRect()
      const maxWidth = 316
      const margin = 8
      const origin = readFixedOrigin()
      const left = Math.max(margin, Math.min(rect.left, window.innerWidth - maxWidth - margin)) - origin.left
      const bottom = Math.max(margin, window.innerHeight - rect.top + 8) + (origin.bottom - window.innerHeight)
      setPopPos({ left, bottom })
    }, [])

    useEffect(() => {
      mountedRef.current = true
      injectStyles()
      activeMountCount += 1
      let cancelled = false
      const timers = []

      const attemptLoad = (attemptIdx) => {
        if (cancelled) return
        readConfig()
          .then((body) => {
            if (cancelled || !mountedRef.current) return
            const nextId = body?.config?.activeProfile || 'standard'
            committedIdRef.current = nextId
            setActiveId(nextId)
            setFullConfig(body.config || null)
            setLoadFailed(false)
          })
          .catch(() => {
            if (cancelled || !mountedRef.current) return
            const delays = [800, 1800, 3500]
            if (attemptIdx < delays.length) {
              timers.push(setTimeout(() => attemptLoad(attemptIdx + 1), delays[attemptIdx]))
            } else {
              setLoadFailed(true)
            }
          })
      }
      attemptLoad(0)

      const onExternal = (ev) => {
        if (ev?.detail?.sourceId === instanceIdRef.current) return
        const nextCfg = ev?.detail?.config
        const nextId = nextCfg?.activeProfile
        if (!nextId || !mountedRef.current) return
        if (pendingIdRef.current === null && !inFlightRef.current) {
          committedIdRef.current = nextId
          setActiveId(nextId)
        }
        setFullConfig(nextCfg)
        setLoadFailed(false)
      }
      if (typeof window !== 'undefined') window.addEventListener(CONFIG_CHANGED_EVENT, onExternal)
      return () => {
        cancelled = true
        mountedRef.current = false
        for (const t of timers) clearTimeout(t)
        if (hoverLeaveTimerRef.current) {
          clearTimeout(hoverLeaveTimerRef.current)
          hoverLeaveTimerRef.current = null
        }
        if (helpLeaveTimerRef.current) {
          clearTimeout(helpLeaveTimerRef.current)
          helpLeaveTimerRef.current = null
        }
        if (commitTimerRef.current) {
          clearTimeout(commitTimerRef.current)
          commitTimerRef.current = null
        }
        if (comboTimerRef.current) {
          clearTimeout(comboTimerRef.current)
          comboTimerRef.current = null
        }
        if (vignetteTimerRef.current) {
          clearTimeout(vignetteTimerRef.current)
          vignetteTimerRef.current = null
        }
        if (pendingIdRef.current !== null && pendingIdRef.current !== committedIdRef.current && !inFlightRef.current) {
          writeConfig({ activeProfile: pendingIdRef.current }).catch(() => {})
        }
        if (typeof window !== 'undefined') window.removeEventListener(CONFIG_CHANGED_EVENT, onExternal)
        activeMountCount = Math.max(0, activeMountCount - 1)
        removeStylesIfUnused()
      }
    }, [])

    const flushQueue = useCallback(async () => {
      if (inFlightRef.current) return
      inFlightRef.current = true
      if (mountedRef.current) setSaving(true)
      try {
        while (pendingIdRef.current !== null) {
          const targetId = pendingIdRef.current
          pendingIdRef.current = null
          const fallbackId = committedIdRef.current
          try {
            const body = await writeConfig({ activeProfile: targetId })
            const serverId = body?.config?.activeProfile || targetId
            committedIdRef.current = serverId
            broadcastConfigChanged(body.config, instanceIdRef.current)
            if (!mountedRef.current) continue
            if (pendingIdRef.current === null) setActiveId(serverId)
            if (body?.config) setFullConfig(body.config)
            setLoadFailed(false)
          } catch {
            if (!mountedRef.current) continue
            if (committedIdRef.current === fallbackId && pendingIdRef.current === null) {
              setActiveId(fallbackId)
            }
          }
        }
      } finally {
        inFlightRef.current = false
        if (mountedRef.current) setSaving(false)
      }
    }, [])

    const triggerDetentFx = useCallback((targetId, fromIdx, toIdx, { sameTap = false } = {}) => {
      const nextCombo = Math.min(99, comboCountRef.current + 1)
      comboCountRef.current = nextCombo
      if (comboTimerRef.current) clearTimeout(comboTimerRef.current)
      comboTimerRef.current = setTimeout(() => {
        comboTimerRef.current = null
        comboCountRef.current = 0
        if (mountedRef.current) {
          setFxState((prev) => ({ ...prev, combo: 0 }))
        }
      }, CAPSULE_COMBO_RESET_MS)

      const dir = sameTap ? 'tap' : (toIdx > fromIdx ? 'right' : 'left')
      const stopMeta = PROFILE_STOPS[toIdx] || PROFILE_STOPS[1]
      setFxState((prev) => ({
        tick: prev.tick + 1,
        tierId: targetId,
        accent: stopMeta.accent,
        dir,
        stopIdx: toIdx,
        combo: nextCombo,
        sameTap,
      }))
      if (sfxEnabledRef.current) {
        playCapsuleDetentSound(targetId, nextCombo, sameTap)
      }

      const rect = wrapRef.current?.getBoundingClientRect?.()
      const winW = typeof window !== 'undefined' ? (window.innerWidth || 1280) : 1280
      const winH = typeof window !== 'undefined' ? (window.innerHeight || 800) : 800
      const vigX = rect && rect.width > 0
        ? Math.max(32, Math.min(winW - 32, rect.left + rect.width * ((toIdx + 0.5) / 3)))
        : 100
      const vigBottom = rect
        ? Math.max(12, winH - rect.top + 2)
        : 56
      const vigOrigin = readFixedOrigin()
      setVignette((prev) => ({
        tick: (prev?.tick || 0) + 1,
        tierId: targetId,
        accent: stopMeta.accent,
        x: vigX - vigOrigin.left,
        bottom: vigBottom + (vigOrigin.bottom - winH),
      }))
      if (vignetteTimerRef.current) clearTimeout(vignetteTimerRef.current)
      vignetteTimerRef.current = setTimeout(() => {
        vignetteTimerRef.current = null
        if (mountedRef.current) setVignette(null)
      }, CAPSULE_VIGNETTE_MS)
    }, [])

    const commitProfile = useCallback((nextId, { fromIdxOverride = null, skipFx = false } = {}) => {
      if (!nextId) return
      const prevIdx = fromIdxOverride !== null
        ? fromIdxOverride
        : Math.max(0, PROFILE_STOPS.findIndex((s) => s.id === activeId))
      const nextIdx = Math.max(0, PROFILE_STOPS.findIndex((s) => s.id === nextId))
      const isSame = nextId === activeId

      if (!skipFx) {
        triggerDetentFx(nextId, prevIdx, nextIdx, { sameTap: isSame })
      }

      if (nextId === committedIdRef.current && pendingIdRef.current === null && !inFlightRef.current) return
      setActiveId(nextId)
      pendingIdRef.current = nextId
      if (commitTimerRef.current) clearTimeout(commitTimerRef.current)
      commitTimerRef.current = setTimeout(() => {
        commitTimerRef.current = null
        void flushQueue()
      }, CAPSULE_COMMIT_DEBOUNCE_MS)
    }, [activeId, flushQueue, triggerDetentFx])

    const ratioFromClientX = (clientX) => {
      const el = wrapRef.current
      if (!el) return 0.5
      const rect = el.getBoundingClientRect()
      if (!rect || rect.width <= 0) return 0.5
      return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width))
    }

    const idxFromRatio = (r) => {
      if (r < 1 / 3) return 0
      if (r < 2 / 3) return 1
      return 2
    }

    const activeIdx = Math.max(0, PROFILE_STOPS.findIndex((s) => s.id === activeId))
    const activeStop = PROFILE_STOPS[activeIdx] || PROFILE_STOPS[1]
    const previewIdx = dragRatio !== null ? idxFromRatio(dragRatio) : activeIdx
    const previewStop = PROFILE_STOPS[previewIdx] || activeStop
    const previewProfile = fullConfig ? resolveProfileClient(fullConfig, previewStop.id) : null
    const previewGates = previewProfile?.gates || null

    const thumbLeftPct = dragRatio !== null
      ? magneticThumbPct(dragRatio)
      : activeIdx * 100

    // 档位小动画播放期间让出胶囊正上方的空间：遥测预览框暂时收起，动画直接落在所选档位上方；
    // 拖拽中或说明被钉住时仍保留预览框（钉住时整体上抬，避免与动画重叠）。
    const vignetteActive = vignette !== null
    const showPop = (hovered || focused || dragRatio !== null || helpPinned)
      && (!vignetteActive || helpPinned || dragRatio !== null)
    const showHelp = showPop && (helpHover || helpFocused || helpPinned)
    useEffect(() => {
      if (showPop) {
        updatePopPosition()
      } else {
        setHelpHover(false)
        setHelpFocused(false)
      }
    }, [showPop, updatePopPosition])

    useEffect(() => {
      if (!helpPinned || typeof document === 'undefined') return undefined
      const onDocPointerDown = (ev) => {
        const target = ev?.target
        if (wrapRef.current?.contains(target) || popRef.current?.contains(target)) return
        setHelpPinned(false)
        setHelpHover(false)
        setHelpFocused(false)
      }
      document.addEventListener('pointerdown', onDocPointerDown)
      return () => document.removeEventListener('pointerdown', onDocPointerDown)
    }, [helpPinned])

    const onPointerEnterWrap = () => {
      if (hoverLeaveTimerRef.current) {
        clearTimeout(hoverLeaveTimerRef.current)
        hoverLeaveTimerRef.current = null
      }
      updatePopPosition()
      setHovered(true)
    }

    const onPointerLeaveWrap = () => {
      if (hoverLeaveTimerRef.current) clearTimeout(hoverLeaveTimerRef.current)
      hoverLeaveTimerRef.current = setTimeout(() => {
        hoverLeaveTimerRef.current = null
        if (mountedRef.current) setHovered(false)
      }, 140)
    }

    const onPointerDown = (ev) => {
      if (ev.button !== 0) return
      setPressed(true)
      lastDragIdxRef.current = activeIdx
      const el = wrapRef.current
      if (el && typeof el.setPointerCapture === 'function') {
        try { el.setPointerCapture(ev.pointerId) } catch { /* noop */ }
      }
      dragStateRef.current = { pointerId: ev.pointerId, startX: ev.clientX, startIdx: activeIdx, moved: false, lastCrossedId: null }
    }

    const onPointerMove = (ev) => {
      const r = ratioFromClientX(ev.clientX)
      if (wrapRef.current && wrapRef.current.style) {
        wrapRef.current.style.setProperty('--ppg-mx', `${(r * 100).toFixed(1)}%`)
      }
      const ds = dragStateRef.current
      if (!ds || ds.pointerId !== ev.pointerId) return
      if (!ds.moved && Math.abs(ev.clientX - ds.startX) >= 4) ds.moved = true
      if (ds.moved) {
        setDragRatio(r)
        const crossIdx = idxFromRatio(r)
        if (crossIdx !== lastDragIdxRef.current) {
          const prevCross = lastDragIdxRef.current
          lastDragIdxRef.current = crossIdx
          const crossStop = PROFILE_STOPS[crossIdx]
          if (crossStop) {
            ds.lastCrossedId = crossStop.id
            triggerDetentFx(crossStop.id, prevCross, crossIdx, { sameTap: false })
          }
        }
      }
    }

    const onPointerUp = (ev) => {
      const ds = dragStateRef.current
      if (!ds || ds.pointerId !== ev.pointerId) return
      setPressed(false)
      dragStateRef.current = null
      setDragRatio(null)
      const el = wrapRef.current
      if (el && typeof el.releasePointerCapture === 'function') {
        try { el.releasePointerCapture(ev.pointerId) } catch { /* noop */ }
      }
      const r = ratioFromClientX(ev.clientX)
      const stop = PROFILE_STOPS[idxFromRatio(r)]
      if (stop) {
        const skipFx = Boolean(ds.moved && ds.lastCrossedId === stop.id)
        commitProfile(stop.id, { fromIdxOverride: ds.startIdx, skipFx })
      }
    }

    const onPointerCancel = (ev) => {
      const ds = dragStateRef.current
      if (!ds || ds.pointerId !== ev.pointerId) return
      setPressed(false)
      dragStateRef.current = null
      setDragRatio(null)
    }

    const onLostPointerCapture = (ev) => {
      const ds = dragStateRef.current
      if (!ds || (ev?.pointerId !== undefined && ds.pointerId !== ev.pointerId)) return
      setPressed(false)
      dragStateRef.current = null
      setDragRatio(null)
    }

    const onKeyDown = (ev) => {
      if (ev.key === 'ArrowLeft') {
        ev.preventDefault()
        if (activeIdx > 0) commitProfile(PROFILE_STOPS[activeIdx - 1].id)
      } else if (ev.key === 'ArrowRight') {
        ev.preventDefault()
        if (activeIdx < PROFILE_STOPS.length - 1) commitProfile(PROFILE_STOPS[activeIdx + 1].id)
      } else if (ev.key === 'Home') {
        ev.preventDefault()
        commitProfile(PROFILE_STOPS[0].id)
      } else if (ev.key === 'End') {
        ev.preventDefault()
        commitProfile(PROFILE_STOPS[PROFILE_STOPS.length - 1].id)
      } else if (ev.key === 'Enter' || ev.key === ' ') {
        if (ev.target !== wrapRef.current) return
        ev.preventDefault()
        commitProfile(activeStop.id)
      } else if (ev.key === 'Escape') {
        ev.preventDefault()
        if (showHelp) {
          setHelpHover(false)
          setHelpFocused(false)
          setHelpPinned(false)
        } else {
          setHovered(false)
          setFocused(false)
        }
      }
    }

    const onHelpEnter = () => {
      if (helpLeaveTimerRef.current) {
        clearTimeout(helpLeaveTimerRef.current)
        helpLeaveTimerRef.current = null
      }
      setHelpHover(true)
    }

    const onHelpLeave = () => {
      if (helpLeaveTimerRef.current) clearTimeout(helpLeaveTimerRef.current)
      helpLeaveTimerRef.current = setTimeout(() => {
        helpLeaveTimerRef.current = null
        if (mountedRef.current) setHelpHover(false)
      }, 140)
    }

    const onHelpBlur = (ev) => {
      const next = ev?.relatedTarget
      if (next && ((helpBtnRef.current && helpBtnRef.current.contains(next)) || (helpSheetRef.current && helpSheetRef.current.contains(next)))) {
        return
      }
      setHelpFocused(false)
    }

    const onHelpClick = (ev) => {
      ev.stopPropagation()
      if (!helpPinned) {
        setHelpPinned(true)
      } else {
        setHelpPinned(false)
        setHelpHover(false)
        setHelpFocused(false)
      }
    }

    const handleBlurWithin = (ev) => {
      const next = ev?.relatedTarget
      if (next && ((wrapRef.current && wrapRef.current.contains(next)) || (popRef.current && popRef.current.contains(next)))) {
        return
      }
      setFocused(false)
    }

    const toggleSfx = (ev) => {
      ev.stopPropagation()
      const next = !sfxEnabled
      setSfxEnabled(next)
      writeCapsuleSfxPref(next)
      if (next) playCapsuleDetentSound(activeStop.id, 1, true)
    }

    const comboTier = fxState.combo >= 15
      ? 'orbit'
      : fxState.combo >= 8
        ? 'resonance'
        : fxState.combo >= 3
          ? 'detent'
          : 'idle'

    const comboLabel = comboTier === 'orbit'
      ? `ORBIT LOCK ×${fxState.combo}`
      : comboTier === 'resonance'
        ? `RESONANCE ×${fxState.combo}`
        : comboTier === 'detent'
          ? `DETENT ×${fxState.combo}`
          : '点击 / 拖动 / 方向键'

    const recoilType = fxState.tick === 0
      ? 'none'
      : fxState.sameTap
        ? 'tap'
        : fxState.tierId === 'strict'
          ? 'clamp'
          : fxState.dir

    const workerCount = previewProfile?.subagents?.maxWorkerSubagents ?? 0
    const reviewCount = previewProfile?.subagents?.reviewSubagentCount ?? 0

    const renderMeterPips = (count, max = 6) => {
      const clamped = Math.max(0, Math.min(max, count))
      return h('span', { className: 'ppg-meter-bars' }, Array.from({ length: max }, (_, i) =>
        h('span', { key: i, className: i < clamped ? 'ppg-meter-pip ppg-meter-pip-on' : 'ppg-meter-pip' }),
      ))
    }

    const popNode = showPop && popPos ? h('div', {
      key: 'pop',
      ref: popRef,
      role: 'region',
      'aria-label': '档位遥测预览',
      className: 'ppg-capsule-pop ppg-capsule-pop-enter',
      'data-ppg-surface': surface,
      style: { left: `${popPos.left}px`, bottom: `${popPos.bottom + (vignetteActive ? CAPSULE_VIGNETTE_LIFT_PX : 0)}px` },
      onMouseEnter: onPointerEnterWrap,
      onMouseLeave: onPointerLeaveWrap,
      onPointerDown: (ev) => ev.stopPropagation(),
      onPointerMove: (ev) => ev.stopPropagation(),
      onPointerUp: (ev) => ev.stopPropagation(),
      onPointerCancel: (ev) => ev.stopPropagation(),
      onBlur: handleBlurWithin,
      onKeyDown: (ev) => {
        if (ev.key === 'Escape') {
          ev.preventDefault()
          if (showHelp) {
            setHelpHover(false)
            setHelpFocused(false)
            setHelpPinned(false)
            helpBtnRef.current?.focus?.()
          } else {
            setHovered(false)
            setFocused(false)
            wrapRef.current?.focus?.()
          }
        }
      },
    }, [
      h('div', { key: 'band', className: 'ppg-pop-band' }, [
        h('span', { key: 'b1', className: previewIdx === 0 ? 'ppg-pop-band-seg ppg-pop-band-seg-1 ppg-pop-band-seg-on' : 'ppg-pop-band-seg ppg-pop-band-seg-1' }),
        h('span', { key: 'b2', className: previewIdx === 1 ? 'ppg-pop-band-seg ppg-pop-band-seg-2 ppg-pop-band-seg-on' : 'ppg-pop-band-seg ppg-pop-band-seg-2' }),
        h('span', { key: 'b3', className: previewIdx === 2 ? 'ppg-pop-band-seg ppg-pop-band-seg-3 ppg-pop-band-seg-on' : 'ppg-pop-band-seg ppg-pop-band-seg-3' }),
      ]),
      h('div', { key: 'h', style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' } }, [
        h('span', { key: 't', style: { fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: '5px' } }, [
          Icon(React, previewStop.icon, 13),
          `${previewStop.code} · ${previewStop.fullTitle}`,
        ]),
        h('span', { key: 'st', style: { fontFamily: 'var(--ppg-font-mono)', fontSize: '10px', color: 'var(--ppg-muted)' } },
          saving ? 'SYNCING' : previewStop.enTag),
      ]),
      h('span', { key: 'd', style: { fontSize: '11px', color: 'var(--ppg-muted)' } }, previewStop.tagline),
      previewProfile
        ? h('div', { key: 'g', style: { display: 'flex', flexDirection: 'column', gap: '6px', paddingTop: '5px', borderTop: '1px solid var(--ppg-rule)' } }, [
            h('div', { key: 'mat', style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' } }, [
              h('span', { key: 'cells', className: 'ppg-pop-matrix' }, GATE_DEFS.map((gd, gIdx) => {
                const armed = Boolean(previewGates?.[gd.key])
                return h('span', {
                  key: `${gd.key}-${previewStop.id}`,
                  className: armed ? 'ppg-pop-gate ppg-pop-gate-on' : 'ppg-pop-gate',
                  'data-accent': previewStop.accent,
                  style: { '--gate-i': gIdx },
                }, gd.letter)
              })),
              h('span', { key: 'tier', style: { fontFamily: 'var(--ppg-font-mono)', fontSize: '11px', fontWeight: 700 } },
                `REVIEW ${previewProfile.reviewTier || 'L2'}`),
            ]),
            h('div', { key: 'meters', className: 'ppg-pop-meters' }, [
              h('span', { key: 'w', className: 'ppg-meter-row' }, [`W${workerCount}`, renderMeterPips(workerCount)]),
              h('span', { key: 'r', className: 'ppg-meter-row' }, [`R${reviewCount}`, renderMeterPips(reviewCount)]),
            ]),
          ])
        : h('span', { key: 'ld', style: { fontFamily: 'var(--ppg-font-mono)', fontSize: '11px', color: 'var(--ppg-muted)' } },
            loadFailed ? '配置未就绪（后端离线）' : '正在读取配置…'),
      h('div', { key: 'ft', className: 'ppg-pop-footer' }, [
        h('span', { key: 'cb', className: 'ppg-combo-badge', 'data-combo-tier': comboTier }, comboLabel),
        h('div', { key: 'acts', className: 'ppg-pop-actions' }, [
          h('button', {
            key: 'help',
            ref: helpBtnRef,
            type: 'button',
            className: 'ppg-help-btn',
            'aria-label': '查看面板指标与按钮说明',
            'aria-expanded': showHelp ? 'true' : 'false',
            'aria-controls': 'ppg-capsule-help-legend',
            onMouseEnter: onHelpEnter,
            onMouseLeave: onHelpLeave,
            onFocus: () => setHelpFocused(true),
            onBlur: onHelpBlur,
            onClick: onHelpClick,
          }, '?'),
          h('button', {
            key: 'sfx',
            type: 'button',
            className: 'ppg-sfx-btn',
            'aria-pressed': sfxEnabled ? 'true' : 'false',
            onClick: toggleSfx,
          }, sfxEnabled ? 'SFX 开' : 'SFX 静音'),
        ]),
      ]),
      showHelp ? h('div', {
        key: 'legend',
        id: 'ppg-capsule-help-legend',
        ref: helpSheetRef,
        className: 'ppg-help-sheet',
        onMouseEnter: onHelpEnter,
        onMouseLeave: onHelpLeave,
      }, [
        h('div', { key: 'ae', className: 'ppg-help-row' }, [
          h('span', { key: 'k', className: 'ppg-help-key' }, 'A–E'),
          h('span', { key: 'd', className: 'ppg-help-desc' }, '五道同步闸门（实心=开启）：A 起手定盘、B 拦第3个计划外脚本、C 拦同文件连续盲改、D 拦 Temp 临时脚本、E 验证循环熔断。'),
        ]),
        h('div', { key: 'lv', className: 'ppg-help-row' }, [
          h('span', { key: 'k', className: 'ppg-help-key' }, 'L1–L3'),
          h('span', { key: 'd', className: 'ppg-help-desc' }, 'REVIEW 审查深度：L1 快速自查，L2 中档证伪审查，L3 严格对抗审查。'),
        ]),
        h('div', { key: 'w', className: 'ppg-help-row' }, [
          h('span', { key: 'k', className: 'ppg-help-key' }, 'W'),
          h('span', { key: 'd', className: 'ppg-help-desc' }, '工作子代理（Worker）并发配额上限，右侧竖格表示配额档位。'),
        ]),
        h('div', { key: 'r', className: 'ppg-help-row' }, [
          h('span', { key: 'k', className: 'ppg-help-key' }, 'R'),
          h('span', { key: 'd', className: 'ppg-help-desc' }, '只读审查子代理（Review）并发配额上限。'),
        ]),
        h('div', { key: 'sfx', className: 'ppg-help-row' }, [
          h('span', { key: 'k', className: 'ppg-help-key' }, 'SFX'),
          h('span', { key: 'd', className: 'ppg-help-desc' }, '本地浏览器合成的机械拨钮段落音效开关（零联网，自动记住设置）。'),
        ]),
      ]) : null,
    ]) : null

    const inlinePop = popNode

    const renderTierFxLayer = () => {
      if (fxState.tick === 0) return null
      if (fxState.tierId === 'light') {
        return h('div', { key: `fx-${fxState.tick}`, className: 'ppg-capsule-fx-layer', 'aria-hidden': 'true' }, [
          h('span', { key: 'beam', className: 'ppg-fx-slipstream' }),
        ])
      }
      if (fxState.tierId === 'standard') {
        return h('div', { key: `fx-${fxState.tick}`, className: 'ppg-capsule-fx-layer', 'aria-hidden': 'true' }, [
          h('span', { key: 'rl', className: 'ppg-fx-reticle-l' }),
          h('span', { key: 'rr', className: 'ppg-fx-reticle-r' }),
          h('span', { key: 'rg', className: 'ppg-fx-ring' }),
        ])
      }
      return h('div', { key: `fx-${fxState.tick}`, className: 'ppg-capsule-fx-layer', 'aria-hidden': 'true' }, [
        h('span', { key: 'hz', className: 'ppg-fx-hazard' }),
        h('span', { key: 'ct', className: 'ppg-fx-clamp-top' }),
        h('span', { key: 'cb', className: 'ppg-fx-clamp-bot' }),
      ])
    }

    const sparkCount = fxState.combo >= 4 ? SPARK_VECTORS.length : 5
    const originPct = fxState.stopIdx === 0 ? '16.7%' : fxState.stopIdx === 1 ? '50%' : '83.3%'

    return h('div', {
      ref: wrapRef,
      className: 'ppg-capsule-wrap',
      'data-ppg-surface': surface,
      'data-accent': previewStop.accent,
      'data-pressed': pressed ? 'true' : 'false',
      'data-dragging': dragRatio !== null ? 'true' : 'false',
      'data-combo-tier': comboTier,
      role: 'slider',
      tabIndex: 0,
      'aria-label': `任务节奏档位（当前：${activeStop.fullTitle}）`,
      'aria-valuemin': 0,
      'aria-valuemax': PROFILE_STOPS.length - 1,
      'aria-valuenow': previewIdx,
      'aria-valuetext': previewStop.fullTitle,
      onPointerEnter: onPointerEnterWrap,
      onPointerLeave: onPointerLeaveWrap,
      onFocus: () => { updatePopPosition(); setFocused(true) },
      onBlur: handleBlurWithin,
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onPointerCancel,
      onLostPointerCapture,
      onKeyDown,
    }, [
      h('span', { key: 'cb-probe', ref: cbProbeRef, className: 'ppg-cb-probe', 'aria-hidden': 'true' }),
      h('svg', {
        key: 'bezel',
        className: 'ppg-capsule-bezel',
        viewBox: '0 0 196 34',
        preserveAspectRatio: 'none',
        'aria-hidden': 'true',
      }, [
        h('polygon', {
          key: 'lug-l',
          className: 'ppg-bezel-lug',
          points: '1,10 8,6 8,28 1,24',
        }),
        h('polygon', {
          key: 'lug-r',
          className: 'ppg-bezel-lug',
          points: '195,10 188,6 188,28 195,24',
        }),
        h('polygon', {
          key: 'hull',
          className: 'ppg-bezel-hull',
          points: '14,1 182,1 189,8 189,26 182,33 14,33 7,26 7,8',
        }),
        h('line', { key: 't1', className: 'ppg-bezel-trim', x1: 20, y1: 3, x2: 46, y2: 3 }),
        h('line', { key: 't2', className: 'ppg-bezel-trim', x1: 150, y1: 31, x2: 176, y2: 31 }),
        h('circle', { key: 'rv-l', className: 'ppg-bezel-rivet', cx: 11, cy: 17, r: 1.5 }),
        h('circle', { key: 'rv-r', className: 'ppg-bezel-rivet', cx: 185, cy: 17, r: 1.5 }),
      ]),
      h('div', {
        key: 'stage',
        className: 'ppg-capsule-stage',
        'data-recoil': recoilType === 'none' ? 'none' : `${recoilType}-${fxState.tick % 2}`,
      }, [
        h('span', { key: 'reticle', className: 'ppg-capsule-reticle', 'aria-hidden': 'true' }),
        h('div', { key: 'rail', className: 'ppg-capsule-rail', 'aria-hidden': 'true' }, [
          h('span', { key: 'r1', className: previewIdx === 0 || fxState.combo >= 15 ? 'ppg-rail-seg ppg-rail-seg-1 ppg-rail-seg-active' : 'ppg-rail-seg ppg-rail-seg-1' }),
          h('span', { key: 'r2', className: previewIdx === 1 || fxState.combo >= 15 ? 'ppg-rail-seg ppg-rail-seg-2 ppg-rail-seg-active' : 'ppg-rail-seg ppg-rail-seg-2' }),
          h('span', { key: 'r3', className: previewIdx === 2 || fxState.combo >= 15 ? 'ppg-rail-seg ppg-rail-seg-3 ppg-rail-seg-active' : 'ppg-rail-seg ppg-rail-seg-3' }),
          fxState.combo >= 4 && fxState.tick > 0
            ? h('span', { key: `surge-${fxState.tick}`, className: 'ppg-rail-surge-beam' })
            : null,
        ]),
        h('div', { key: 'track', className: 'ppg-capsule-track' }, [
          renderTierFxLayer(),
          h('div', {
            key: 'thumb',
            className: 'ppg-capsule-thumb',
            'data-accent': previewStop.accent,
            style: {
              transform: `translateX(${thumbLeftPct}%)`,
            },
          }, [
            h('div', {
              key: 'inner',
              className: 'ppg-capsule-thumb-inner',
              'data-dir': fxState.tick > 0 ? `${fxState.dir}-${fxState.tick % 2}` : 'none',
            }),
          ]),
          ...PROFILE_STOPS.map((stop, idx) => {
            const isCur = idx === previewIdx
            const triggerIconFx = isCur && fxState.tick > 0
            return h('span', {
              key: stop.id,
              className: isCur ? 'ppg-capsule-stop ppg-capsule-stop-active' : 'ppg-capsule-stop',
            }, [
              h('span', {
                key: triggerIconFx ? `ic-${fxState.tick}` : 'ic-0',
                className: 'ppg-capsule-stop-icon',
                'data-fx-icon': triggerIconFx ? stop.icon : 'none',
              }, Icon(React, stop.icon, 11)),
              h('span', { key: 'lb' }, stop.label),
            ])
          }),
        ]),
      ]),
      fxState.tick > 0
        ? h('div', { key: `burst-${fxState.tick}`, className: 'ppg-capsule-burst', 'aria-hidden': 'true' },
            SPARK_VECTORS.slice(0, sparkCount).map((sp, i) =>
              h('span', {
                key: i,
                className: sp.wide ? 'ppg-spark ppg-spark-wide' : 'ppg-spark',
                'data-accent': fxState.accent,
                style: {
                  left: originPct,
                  '--dx': sp.dx,
                  '--dy': sp.dy,
                  '--rot': sp.rot,
                  '--delay': sp.delay,
                },
              }),
            ))
        : null,
      vignette ? h('div', {
        key: `vig-${vignette.tick}`,
        className: `ppg-capsule-vignette ppg-vignette-wrap-${vignette.tierId}`,
        'data-ppg-surface': surface,
        'data-tier': vignette.tierId,
        'aria-hidden': 'true',
        style: { left: `${vignette.x}px`, bottom: `${vignette.bottom}px` },
      }, TierVignette(React, vignette.tierId)) : null,
      inlinePop,
    ])
  }

  return ProfileCapsule
}

/** 宿主注入的 UI 壳：把卡片挂到设置页，并把三档胶囊挂到输入框左下角。 */
const inject = ['slots']

function makeApply(requireFn) {
  return function apply(ctx) {
    const React = requireFn('react')
    let ReactDOM = null
    try {
      ReactDOM = requireFn('react-dom')
    } catch {
      ReactDOM = null
    }
    const ConfigPanel = createPanel(React)
    const ProfileCapsule = createProfileCapsule(React, ReactDOM)
    const disposers = []
    try {
      disposers.push(ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
        name: 'plugins.bundle.config',
        key: PLUGIN_ID,
        inject: () => ({}),
      }, ConfigPanel)))
    } catch (e) {
      try { console.warn(`[${PLUGIN_ID}] config panel registration failed:`, e) } catch { /* noop */ }
    }
    try {
      disposers.push(ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
        name: 'conversation.input.left',
        id: `${PLUGIN_ID}-profile-capsule`,
        order: 15,
        label: '任务节奏档位',
        inject: () => ({}),
      }, ProfileCapsule)))
    } catch (e) {
      try { console.warn(`[${PLUGIN_ID}] input capsule registration failed:`, e) } catch { /* noop */ }
    }
    const cleanup = () => {
      for (const dispose of disposers.splice(0)) {
        try { dispose() } catch { /* noop */ }
      }
      if (capsuleAudioCtx && typeof capsuleAudioCtx.close === 'function') {
        try { capsuleAudioCtx.close().catch(() => {}) } catch { /* noop */ }
      }
      capsuleAudioCtx = null
      removeStylesIfUnused()
    }
    try {
      if (typeof ctx.effect === 'function') {
        ctx.effect(() => cleanup, `${PLUGIN_ID}: config panel`)
        return undefined
      }
    } catch { /* noop */ }
    return cleanup
  }
}

function factory(requireFn) {
  return { inject, apply: makeApply(requireFn) }
}

const REGISTRATION = { id: PLUGIN_ID, factory }

if (typeof window !== 'undefined') {
  const loader = window.__ModuleLoader__
  if (loader !== undefined && loader !== null && typeof loader.load === 'function') loader.load(REGISTRATION)
}
if (typeof module !== 'undefined' && module !== null && module.exports !== undefined) module.exports = REGISTRATION

})()
