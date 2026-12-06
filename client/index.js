/**
 * plan-and-pace-guard 设置面板（零构建版）。
 *
 * 设计约束：
 *   1. 不引入任何第三方依赖：只用宿主提供的 `react`，手写 React.createElement。
 *   2. 不做打包：文件本身就是宿主 `window.__ModuleLoader__` 能直接吃的 UMD 形状，
 *      `npm pack` / GitHub Release 的 .tgz 里原样可跑。
 *   3. 只在设置页的 `plugins.bundle.config` 槽位注册一张卡，key 必须等于包名。
 *   4. 所有取值范围内提示与服务端 `CONFIG_LIMITS` 一致，前端先拦一层，
 *      真正的权威校验在服务端 PUT 接口。
 *
 * 主题：只用 DSH 的 CSS 变量（--dsw-alias-*），不写死颜色，明暗主题自动跟随。
 */

/* eslint-disable no-undef */
;(function clientModule() {
  'use strict'

const PLUGIN_ID = 'plan-and-pace-guard'
const CONFIG_PATH = `/api/${PLUGIN_ID}/config`
const FETCH_TIMEOUT_MS = 15000

/** 数值字段：范围与说明必须与 core/config.js 的 CONFIG_LIMITS 对齐。 */
const NUMBER_FIELDS = [
  {
    key: 'maxScriptWrites',
    label: '硬拦阈值：同一文件写入次数',
    hint: '同一阶段对同一个代码文件写第 N 次时硬拦；默认 4，即第 5 次被拦。',
    min: 1, max: 50, step: 1,
  },
  {
    key: 'microReadWindow',
    label: '碎片读取判定窗口（行）',
    hint: '连续多次只读同一文件的很小片段时，视为碎步读取。默认 2500。',
    min: 200, max: 20000, step: 100,
  },
  {
    key: 'microReadTimes',
    label: '碎片读取触发次数',
    hint: '窗口内累计这么多次碎片读取后提醒一次。默认 3。',
    min: 2, max: 20, step: 1,
  },
  {
    key: 'cmdFailureTimes',
    label: '连续命令失败次数',
    hint: '同一条命令连续失败到这个次数，提醒换依据而不是再试一次。默认 2。',
    min: 2, max: 20, step: 1,
  },
  {
    key: 'cooldownSteps',
    label: '提醒冷却步数',
    hint: '两次同类提醒之间至少间隔多少个工具调用，防止刷屏。默认 3。',
    min: 1, max: 50, step: 1,
  },
  {
    key: 'sectionOrder',
    label: '系统提示段落排序值',
    hint: '静态规范段落在系统提示里的位置，越小越靠前。默认 95。改动会重新注册段落。',
    min: 0, max: 1000, step: 1,
  },
]

/** 列表字段：逗号或换行分隔都能编辑。 */
const LIST_FIELDS = [
  {
    path: ['toolsets', 'extraMutate'],
    label: '额外写改类工具',
    hint: '除内置写改工具外，还要按写改统计的工具有哪些（每行一个工具名）。',
  },
  {
    path: ['toolsets', 'extraShell'],
    label: '额外命令类工具',
    hint: '按「运行命令」对待的工具名，成功会重置写改计数。',
  },
  {
    path: ['toolsets', 'extraReadonly'],
    label: '额外只读类工具',
    hint: '按「只读」对待的工具名，不参与写改计数。',
  },
  {
    path: ['envNoisePatterns'],
    label: '环境噪音正则片段',
    hint: '命令输出里命中这些片段时按环境噪音处理，不算真实失败。每行一个片段，会拼成一条不区分大小写的正则。',
  },
]

/** 开关字段。 */
const TOGGLE_FIELDS = [
  { path: ['gates', 'a'], label: '闸门 A：起手定盘', hint: '还没提交计划就要改代码时，拦一次并要求先定盘。' },
  { path: ['gates', 'b'], label: '闸门 B：计划外第 3 个脚本', hint: '一个阶段里写第 3 个不同代码文件且不在计划内时，拦一次。' },
  { path: ['gates', 'c'], label: '闸门 C：连续盲改硬拦', hint: '同一文件写入次数达到阈值后直接硬拦，必须换依据。' },
  { path: ['guidance'], label: '静态节奏规范', hint: '在系统提示里插入 5 条作业纪律段落。' },
]

const S = {
  root: {
    display: 'flex',
    flexDirection: 'column',
    gap: '18px',
    color: 'var(--dsw-alias-label-primary)',
    fontSize: '13px',
    lineHeight: 1.6,
  },
  header: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'baseline',
    gap: '10px',
    paddingBottom: '10px',
    borderBottom: '1px solid var(--dsw-alias-border-l1)',
  },
  title: { fontSize: '15px', fontWeight: 600, margin: 0 },
  meta: {
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
    fontSize: '11px',
    color: 'var(--dsw-alias-label-tertiary)',
    fontVariantNumeric: 'tabular-nums',
  },
  section: {
    display: 'flex',
    flexDirection: 'column',
    gap: '10px',
    padding: '14px',
    borderRadius: '10px',
    border: '1px solid var(--dsw-alias-border-l1)',
    background: 'var(--dsw-alias-bg-layer-1)',
  },
  sectionTitle: {
    margin: 0,
    fontSize: '12px',
    fontWeight: 600,
    letterSpacing: '0.04em',
    textTransform: 'uppercase',
    color: 'var(--dsw-alias-label-secondary)',
  },
  row: {
    display: 'grid',
    gridTemplateColumns: 'minmax(180px, 260px) minmax(120px, 200px)',
    alignItems: 'center',
    gap: '12px',
  },
  rowWide: {
    display: 'flex',
    flexDirection: 'column',
    gap: '6px',
  },
  label: { color: 'var(--dsw-alias-label-primary)' },
  hint: { fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)' },
  input: {
    height: '32px',
    padding: '0 10px',
    borderRadius: '8px',
    border: '1px solid var(--dsw-alias-border-l2)',
    background: 'var(--dsw-alias-bg-layer-2)',
    color: 'var(--dsw-alias-label-primary)',
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
    fontSize: '12px',
    fontVariantNumeric: 'tabular-nums',
    width: '100%',
    boxSizing: 'border-box',
  },
  inputInvalid: { borderColor: 'var(--dsw-alias-state-error-primary)' },
  textarea: {
    minHeight: '62px',
    padding: '8px 10px',
    borderRadius: '8px',
    border: '1px solid var(--dsw-alias-border-l2)',
    background: 'var(--dsw-alias-bg-layer-2)',
    color: 'var(--dsw-alias-label-primary)',
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
    fontSize: '12px',
    resize: 'vertical',
    width: '100%',
    boxSizing: 'border-box',
  },
  switchRow: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: '10px',
  },
  checkbox: { marginTop: '4px', accentColor: 'var(--dsw-alias-button-primary-fill)' },
  actions: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '10px' },
  primaryButton: {
    height: '32px',
    padding: '0 16px',
    borderRadius: '8px',
    border: '1px solid var(--dsw-alias-button-primary-fill)',
    background: 'var(--dsw-alias-button-primary-fill)',
    color: 'var(--dsw-alias-label-primary-foreground)',
    fontSize: '12px',
    fontWeight: 600,
    cursor: 'pointer',
  },
  secondaryButton: {
    height: '32px',
    padding: '0 14px',
    borderRadius: '8px',
    border: '1px solid var(--dsw-alias-border-l2)',
    background: 'transparent',
    color: 'var(--dsw-alias-label-primary)',
    fontSize: '12px',
    cursor: 'pointer',
  },
  status: { fontSize: '12px' },
  statusOk: { color: 'var(--dsw-alias-label-secondary)' },
  statusError: { color: 'var(--dsw-alias-state-error-primary)' },
  statusWarn: { color: 'var(--dsw-alias-state-warn-primary)' },
  grid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))',
    gap: '8px',
  },
  chip: {
    display: 'flex',
    justifyContent: 'space-between',
    gap: '8px',
    padding: '6px 10px',
    borderRadius: '8px',
    border: '1px solid var(--dsw-alias-border-l1)',
    background: 'var(--dsw-alias-bg-layer-2)',
    fontSize: '11px',
  },
  chipKey: { color: 'var(--dsw-alias-label-tertiary)' },
  chipValue: {
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
    fontVariantNumeric: 'tabular-nums',
  },
}

function getIn(obj, path) {
  let cur = obj
  for (const key of path) {
    if (cur === null || cur === undefined) return undefined
    cur = cur[key]
  }
  return cur
}

function setIn(obj, path, value) {
  const out = Array.isArray(obj) ? [...obj] : { ...obj }
  let cur = out
  for (let i = 0; i < path.length - 1; i += 1) {
    const key = path[i]
    const next = cur[key]
    cur[key] = Array.isArray(next) ? [...next] : { ...(next && typeof next === 'object' ? next : {}) }
    cur = cur[key]
  }
  cur[path[path.length - 1]] = value
  return out
}

function splitList(text) {
  return Array.from(new Set(
    String(text)
      .split(/[,\n\r]+/)
      .map((x) => x.trim())
      .filter((x) => x.length > 0),
  ))
}

function fetchWithTimeout(url, init) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null
  const timer = controller === null ? null : setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  const options = { ...init }
  if (controller !== null) options.signal = controller.signal
  return fetch(url, options).finally(() => {
    if (timer !== null) clearTimeout(timer)
  })
}

/** 读配置：任何失败都返回 null，由调用方显示降级提示。 */
async function readConfig() {
  try {
    const response = await fetchWithTimeout(CONFIG_PATH, {
      method: 'GET',
      headers: { accept: 'application/json' },
      cache: 'no-store',
    })
    if (!response || response.ok !== true) return null
    const body = await response.json()
    if (!body || body.ok !== true || typeof body.config !== 'object' || body.config === null) return null
    return body
  } catch {
    return null
  }
}

/** 写配置：宿主写操作恒回 200，成败看 body.ok。 */
async function writeConfig(patch) {
  try {
    const response = await fetchWithTimeout(CONFIG_PATH, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      cache: 'no-store',
      body: JSON.stringify(patch),
    })
    let body = null
    try {
      body = await response.json()
    } catch {
      body = null
    }
    if (body && body.ok === true) return { ok: true, body }
    const detail = body && Array.isArray(body.errors) && body.errors.length > 0
      ? body.errors.join('；')
      : (body && body.error) || `HTTP ${response && response.status ? response.status : '?'}`
    return { ok: false, error: detail }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

function createPanel(React) {
  const h = React.createElement
  const { useCallback, useEffect, useMemo, useState } = React

  function Toggle(props) {
    const value = props.value !== false
    return h('label', { style: S.switchRow }, [
      h('input', {
        key: 'box',
        type: 'checkbox',
        checked: value,
        style: S.checkbox,
        onChange: (event) => props.onChange(event.target.checked),
      }),
      h('span', { key: 'text', style: { display: 'flex', flexDirection: 'column', gap: '2px' } }, [
        h('span', { key: 'label', style: S.label }, props.label),
        h('span', { key: 'hint', style: S.hint }, props.hint),
      ]),
    ])
  }

  function ConfigPanel(props) {
    const injectedDefaults = props && typeof props.defaults === 'object' ? props.defaults : null
    const [config, setConfig] = useState(null)
    const [defaults, setDefaults] = useState(injectedDefaults)
    const [missing, setMissing] = useState([])
    const [version, setVersion] = useState('')
    const [skill, setSkill] = useState(null)
    const [unreachable, setUnreachable] = useState(false)
    const [status, setStatus] = useState(null)
    const [busy, setBusy] = useState(false)
    const [fieldErrors, setFieldErrors] = useState({})

    const load = useCallback(async () => {
      const body = await readConfig()
      if (body === null) {
        setUnreachable(true)
        return
      }
      setUnreachable(false)
      setConfig(body.config)
      if (body.defaults && typeof body.defaults === 'object') setDefaults(body.defaults)
      setMissing(Array.isArray(body.missing) ? body.missing : [])
      setVersion(typeof body.version === 'string' ? body.version : '')
      setSkill(body.skill && typeof body.skill === 'object' ? body.skill : null)
    }, [])

    useEffect(() => {
      let cancelled = false
      void (async () => {
        if (!cancelled) await load()
      })()
      return () => {
        cancelled = true
      }
    }, [load])

    const numbers = useMemo(() => (config === null ? [] : NUMBER_FIELDS), [config])

    const updateNumber = (field, raw) => {
      const text = String(raw)
      if (text.trim().length === 0) {
        setFieldErrors((prev) => ({ ...prev, [field.key]: '不能留空' }))
        setConfig((prev) => (prev === null ? prev : setIn(prev, [field.key], '')))
        return
      }
      const value = Number(text)
      let message = null
      if (!Number.isFinite(value)) message = '必须是数字'
      else if (field.step === 1 && !Number.isInteger(value)) message = '必须是整数'
      else if (value < field.min || value > field.max) message = `需在 ${field.min}–${field.max} 之间`
      setFieldErrors((prev) => {
        const next = { ...prev }
        if (message === null) delete next[field.key]
        else next[field.key] = message
        return next
      })
      setConfig((prev) => (prev === null ? prev : setIn(prev, [field.key], value)))
    }

    const updateToggle = (path, value) => {
      setConfig((prev) => (prev === null ? prev : setIn(prev, path, value)))
    }

    const updateList = (path, text) => {
      setConfig((prev) => (prev === null ? prev : setIn(prev, path, splitList(text))))
    }

    const save = useCallback(async (payload) => {
      setBusy(true)
      setStatus(null)
      const result = await writeConfig(payload)
      setBusy(false)
      if (!result.ok) {
        setStatus({ kind: 'error', text: `保存失败：${result.error}` })
        return false
      }
      const body = result.body
      if (body.config && typeof body.config === 'object') setConfig(body.config)
      if (body.defaults && typeof body.defaults === 'object') setDefaults(body.defaults)
      setMissing(Array.isArray(body.missing) ? body.missing : [])
      if (typeof body.version === 'string') setVersion(body.version)
      setStatus({
        kind: body.persisted === false ? 'warn' : 'ok',
        text: body.persisted === false
          ? '已立即生效，但没能落盘（宿主数据目录不可写），重启后会回到文件里的旧值。'
          : '已保存并立即生效，不需要重启。',
      })
      return true
    }, [])

    const onSave = useCallback(() => {
      if (config === null) return
      if (Object.keys(fieldErrors).length > 0) {
        setStatus({ kind: 'error', text: '有字段取值不合法，先修正再保存。' })
        return
      }
      void save(config)
    }, [config, fieldErrors, save])

    const onReset = useCallback(() => {
      if (defaults === null) {
        setStatus({ kind: 'error', text: '还没拿到默认配置，稍后重试。' })
        return
      }
      setFieldErrors({})
      setConfig(defaults)
      void save(defaults)
    }, [defaults, save])

    if (unreachable) {
      return h('div', { style: S.root }, [
        h('div', { key: 'head', style: S.header }, [
          h('h3', { key: 't', style: S.title }, '作业节奏闸门'),
          h('span', { key: 'm', style: S.meta }, PLUGIN_ID),
        ]),
        h('div', { key: 'body', style: S.section }, [
          h('p', { key: 'p', style: { margin: 0 } }, '读不到配置接口。插件后端可能没有 HTTP 服务（无头宿主），或者注册路由失败。'),
          h('p', { key: 'p2', style: S.hint }, '这种情况下闸门仍按 cordis.patch.yml 与默认值工作，只是界面无法改配置。'),
          h('div', { key: 'a', style: S.actions }, h('button', {
            type: 'button',
            style: S.secondaryButton,
            onClick: () => void load(),
          }, '重试')),
        ]),
      ])
    }

    if (config === null) {
      return h('div', { style: S.root }, h('span', { style: S.meta }, '正在读取配置…'))
    }

    const capabilityKeys = [
      ['guard', '同步闸门'],
      ['preExecute', '预执行钩子'],
      ['postExecute', '运行期纠偏'],
      ['section', '静态规范段落'],
      ['httpRoute', '配置接口'],
    ]

    return h('div', { style: S.root }, [
      h('div', { key: 'head', style: S.header }, [
        h('h3', { key: 't', style: S.title }, '作业节奏闸门'),
        h('span', { key: 'm', style: S.meta }, `v${version || '?'} · ${PLUGIN_ID}`),
      ]),

      h('div', { key: 'toggles', style: S.section }, [
        h('h4', { key: 'h', style: S.sectionTitle }, '闸门开关'),
        ...TOGGLE_FIELDS.map((field) => h(Toggle, {
          key: field.path.join('.'),
          label: field.label,
          hint: field.hint,
          value: getIn(config, field.path),
          onChange: (next) => updateToggle(field.path, next),
        })),
      ]),

      h('div', { key: 'numbers', style: S.section }, [
        h('h4', { key: 'h', style: S.sectionTitle }, '阈值与窗口'),
        ...numbers.map((field) => {
          const value = getIn(config, [field.key])
          const invalid = fieldErrors[field.key] !== undefined
          return h('div', { key: field.key, style: S.rowWide }, [
            h('div', { key: 'top', style: { display: 'flex', justifyContent: 'space-between', gap: '10px' } }, [
              h('span', { key: 'l', style: S.label }, field.label),
              h('span', {
                key: 'r',
                style: { ...S.hint, fontVariantNumeric: 'tabular-nums' },
              }, `${field.min}–${field.max} · 步进 ${field.step}`),
            ]),
            h('input', {
              key: 'i',
              type: 'number',
              value: value === undefined || value === null ? '' : String(value),
              min: field.min,
              max: field.max,
              step: field.step,
              style: invalid ? { ...S.input, ...S.inputInvalid } : S.input,
              onChange: (event) => updateNumber(field, event.target.value),
            }),
            h('span', { key: 'h', style: invalid ? { ...S.hint, color: 'var(--dsw-alias-state-error-primary)' } : S.hint },
              invalid ? fieldErrors[field.key] : field.hint),
          ])
        }),
      ]),

      h('div', { key: 'lists', style: S.section }, [
        h('h4', { key: 'h', style: S.sectionTitle }, '工具集与噪音模式'),
        ...LIST_FIELDS.map((field) => {
          const value = getIn(config, field.path)
          const text = Array.isArray(value) ? value.join('\n') : ''
          return h('div', { key: field.path.join('.'), style: S.rowWide }, [
            h('span', { key: 'l', style: S.label }, field.label),
            h('textarea', {
              key: 't',
              style: S.textarea,
              value: text,
              spellCheck: false,
              onChange: (event) => updateList(field.path, event.target.value),
            }),
            h('span', { key: 'h', style: S.hint }, field.hint),
          ])
        }),
      ]),

      h('div', { key: 'actions', style: S.actions }, [
        h('button', {
          key: 'save',
          type: 'button',
          style: S.primaryButton,
          disabled: busy === true,
          onClick: onSave,
        }, busy === true ? '保存中…' : '保存并立即生效'),
        h('button', {
          key: 'reset',
          type: 'button',
          style: S.secondaryButton,
          disabled: busy === true,
          onClick: onReset,
        }, '恢复默认'),
        status === null ? null : h('span', {
          key: 'status',
          style: {
            ...S.status,
            ...(status.kind === 'error' ? S.statusError : status.kind === 'warn' ? S.statusWarn : S.statusOk),
          },
        }, status.text),
      ]),

      h('div', { key: 'caps', style: S.section }, [
        h('h4', { key: 'h', style: S.sectionTitle }, '当前宿主能力'),
        h('div', { key: 'g', style: S.grid }, capabilityKeys.map(([key, label]) => {
          const ok = missing.indexOf(key) === -1
          return h('div', { key, style: S.chip }, [
            h('span', { key: 'k', style: S.chipKey }, label),
            h('span', {
              key: 'v',
              style: { ...S.chipValue, color: ok ? 'var(--dsw-alias-label-secondary)' : 'var(--dsw-alias-state-warn-primary)' },
            }, ok ? '可用' : '缺失'),
          ])
        })),
        missing.length === 0
          ? null
          : h('span', { key: 'm', style: S.hint }, `缺失能力全部走降级路径，不会打断宿主：${missing.join('、')}`),
        skill === null
          ? null
          : h('div', { key: 's', style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } }, [
            h('span', { key: 'k', style: S.chipKey }, '内置技能'),
            h('span', {
              key: 'v',
              style: { ...S.chipValue, color: 'var(--dsw-alias-label-secondary)' },
            }, `${skill.name} · 随插件打包`),
            h('span', { key: 'p', style: S.hint }, '若技能列表里还没出现，重载插件后宿主会收集插件 skills/ 目录。'),
          ]),
      ]),
    ])
  }

  return ConfigPanel
}

/** 宿主注入的 UI 壳：把卡片挂到 bundle 设置页的 config 槽位。 */
const inject = ['slots']

function makeApply(requireFn) {
  return function apply(ctx) {
    const React = requireFn('react')
    const ConfigPanel = createPanel(React)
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
      if (typeof ctx.effect === 'function') {
        ctx.effect(() => () => {
          for (const dispose of disposers.splice(0)) {
            try { dispose() } catch { /* noop */ }
          }
        }, `${PLUGIN_ID}: config panel`)
      }
    } catch { /* noop */ }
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
