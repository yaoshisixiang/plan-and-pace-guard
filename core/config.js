/**
 * 配置归一化：所有字段都有默认值，未知字段忽略。
 * 纯函数，不接触宿主。
 */

const DEFAULTS = {
  guidance: true,
  sectionOrder: 95,
  maxScriptWrites: 4,
  microReadWindow: 2500,
  microReadTimes: 3,
  cmdFailureTimes: 2,
  cooldownSteps: 3,
  gates: { a: true, b: true, c: true },
  toolsets: { extraMutate: [], extraShell: [], extraReadonly: [] },
  envNoisePatterns: [],
}

function bool(v, fallback) {
  return typeof v === 'boolean' ? v : fallback
}

function num(v, fallback) {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback
}

function strList(v) {
  return Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.length > 0) : []
}

export function resolveConfig(raw) {
  const cfg = raw && typeof raw === 'object' ? raw : {}
  const gates = cfg.gates && typeof cfg.gates === 'object' ? cfg.gates : {}
  const ts = cfg.toolsets && typeof cfg.toolsets === 'object' ? cfg.toolsets : {}
  return {
    guidance: bool(cfg.guidance, DEFAULTS.guidance),
    sectionOrder: num(cfg.sectionOrder, DEFAULTS.sectionOrder),
    maxScriptWrites: num(cfg.maxScriptWrites, DEFAULTS.maxScriptWrites),
    microReadWindow: num(cfg.microReadWindow, DEFAULTS.microReadWindow),
    microReadTimes: num(cfg.microReadTimes, DEFAULTS.microReadTimes),
    cmdFailureTimes: num(cfg.cmdFailureTimes, DEFAULTS.cmdFailureTimes),
    cooldownSteps: num(cfg.cooldownSteps, DEFAULTS.cooldownSteps),
    gates: {
      a: bool(gates.a, DEFAULTS.gates.a),
      b: bool(gates.b, DEFAULTS.gates.b),
      c: bool(gates.c, DEFAULTS.gates.c),
    },
    toolsets: {
      extraMutate: strList(ts.extraMutate),
      extraShell: strList(ts.extraShell),
      extraReadonly: strList(ts.extraReadonly),
    },
    envNoisePatterns: strList(cfg.envNoisePatterns),
  }
}

export const DEFAULT_CONFIG = DEFAULTS
