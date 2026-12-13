/**
 * dsh-model-refresh — 宿主端（v0.5）。
 *
 * 从每个已配置 provider 自己的接口重新拉取模型列表，并写回
 * `llm-pi-ai` 配置行的 `providers.<名字>.models`（列表整体替换）。
 *
 * 模型参数尽量自动补齐，已有的键一律不动。多来源按优先级合并：
 *   1. 参数快照（snapshots.json）：刷新前保存的旧参数；
 *   2. 接口元数据（endpoint-meta.json）：provider 自己 /models 返回的字段（如 Kimi）；
 *   3. 官方规格表（SPECS）：官方文档与实测核对过的准确值；
 *   4. DSH 内置目录（<provider>.json）；
 *   5. models.dev（modelsdev.json，免费免 Key，24h 缓存）；
 *   6. 其他厂商的 DSH 内置目录同名模型（catalog-other）；
 *   7. 在线探测（probes.json，30 天缓存）：实测输出上限、思考档位枚举、双色纯色 PNG 认图。
 * 仍然补不上的字段（例如陌生模型的上下文窗口）明确列出，由用户通过界面表单或工具手动补。
 * 每次写入后让 DSH 重新解析核对，任一条对不上就自动回滚成写入前的配置。
 *
 * 路由（同源相对路径）：
 *   GET  /dsh-model-refresh/status.json    不联网：每个 provider、每个模型的来源、缺项与实测差异
 *   POST /dsh-model-refresh/preview.json   { providers?: string[] } 只预览增减与将补参数，不写配置
 *   POST /dsh-model-refresh/refresh.json   { providers?: string[] } 刷新列表 + 多来源与自动探测补参数
 *   POST /dsh-model-refresh/fill.json      { providers?: string[] } 只补参数（含自动探测缺项），不改列表
 *   POST /dsh-model-refresh/probe.json     { providers?: string[] } 显式在线探测全部模型并对比配置差异
 *   POST /dsh-model-refresh/set.json       { provider, id, params } 手动补/改单个模型的参数
 *   POST /dsh-model-refresh/restore.json   { provider: string }     用快照恢复模型参数
 *   POST /dsh-model-refresh/prune.json     { providers?: string[] } 移除在线实测已下线 / 无权使用的模型（移除前逐个重新实测确认）
 *
 * Agent 工具 model_list_refresh（action: refresh | preview | status | fill | probe | set | restore | prune）。
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  BASE_LEVELS,
  COMPAT_ANY,
  COMPAT_OFFERED,
  DEFAULTS,
  FIELD_LABELS,
  FIELDS,
  IDENTITY_WIRE,
  LEVELS,
  MODALITIES,
  SOURCE_LABELS,
  SPECS,
  UNPINNABLE_FORMATS,
  catalogFileOf,
  catalogProviderMeta,
  compatOf,
  fetchEndpointMeta,
  inferSiblingCompat,
  loadEndpointMetaCache,
  loadModelsDev,
  lookupModelsDev,
  lookupOtherCatalog,
  readModelsDevCache,
  saveEndpointMetaCache,
} from './lib/sources.js'
import {
  effortsListToMap,
  getFreshProbe,
  hasProbeSignal,
  loadProbeCache,
  mergeProbeRecord,
  probeKey,
  probeModel,
  runProbeBatch,
  saveProbeCache,
} from './lib/probe.js'

export const name = 'dsh-model-refresh'

/** 路由是唯一必需的服务；llm / credentials / configEditor / tools 都按需取。 */
export const inject = ['webServer']

const BASE = '/dsh-model-refresh'
const PROTOCOLS = ['openai-completions', 'anthropic-messages']

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)
const message = (cause) => (cause instanceof Error ? cause.message : String(cause))
const hasParams = (entry) => isObject(entry) && Object.keys(entry).some((key) => key !== 'id')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const sameSet = (a, b) => a.length === b.length && a.every((item) => b.includes(item))
const now = () => new Date().toISOString()

function classifyEntries(entries, builtin) {
  return entries.map((entry) => {
    if (hasParams(entry)) return { id: entry.id, source: 'config' }
    const known = builtin.get(entry.id)
    if (known === undefined) return { id: entry.id, source: 'fallback' }
    return {
      id: entry.id,
      source: 'builtin',
      contextWindow: known.contextWindow,
      maxTokens: known.maxTokens,
      input: Array.isArray(known.inputModalities) ? known.inputModalities : undefined,
    }
  })
}
const idsWithSource = (sources, source) => sources.filter((item) => item.source === source).map((item) => item.id)

const restorableIds = (entries, snapshot) => {
  const saved = new Map((snapshot?.models ?? []).map((entry) => [entry.id, entry]))
  return entries
    .filter((entry) => {
      const old = saved.get(entry.id)
      return old !== undefined && hasParams(old) && Object.keys(old).some((key) => !(key in entry))
    })
    .map((entry) => entry.id)
}

function sendJson(res, payload, status = 200) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 64 * 1024) throw new Error('请求体过大')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (text === '') return {}
  try {
    return JSON.parse(text)
  } catch {
    throw new Error('请求体必须是 JSON')
  }
}

/** 配置里的 models 既可能是字符串也可能是对象，统一成 [{ id, ...参数 }]。 */
function modelEntries(profile) {
  const models = isObject(profile) && Array.isArray(profile.models) ? profile.models : []
  return models
    .map((model) => {
      if (typeof model === 'string') return { id: model }
      if (!isObject(model) || typeof model.id !== 'string' || model.id.length === 0) return null
      return { ...model }
    })
    .filter((entry) => entry !== null)
}

const homeDir = () => process.env.DSH_HOME || join(homedir(), '.dsh')
const snapshotPath = () => join(homeDir(), 'dsh-model-refresh', 'snapshots.json')

/** 默认排除：接口上明显的非对话模型（语音合成/识别、向量、重排、实时接口等）。 */
const DEFAULT_EXCLUDE = [
  '(?:^|[-_/.])(?:tts|asr|embeddings?|rerank|realtime|whisper|transcriptions?|speech|voice[a-z0-9_:-]*)(?:$|[-_/.])',
]

function compileExclude(patterns) {
  return (Array.isArray(patterns) ? patterns : [])
    .filter((pattern) => typeof pattern === 'string' && pattern.length > 0)
    .map((pattern) => {
      try {
        return new RegExp(pattern, 'i')
      } catch {
        return null
      }
    })
    .filter((re) => re !== null)
}

// ---------- 参数校验（复刻 DSH 对模型条目的规则） ----------

export function validateParams(raw, api) {
  if (raw === null || raw === undefined) return { ok: true, params: null }
  if (!isObject(raw)) return { ok: false, errors: [{ field: '', message: '参数必须是一个 JSON 对象。' }] }
  const errors = []
  const params = {}
  const fail = (field, text) => errors.push({ field, message: text })
  for (const key of Object.keys(raw)) {
    if (key !== 'compat' && !FIELDS.includes(key)) fail(key, `「${key}」不是可以写的参数。`)
  }
  if (raw.name !== undefined) {
    if (typeof raw.name !== 'string' || raw.name.trim() === '') fail('name', '名称不能为空。')
    else params.name = raw.name.trim()
  }
  for (const field of ['contextWindow', 'maxTokens']) {
    const value = raw[field]
    if (value === undefined) continue
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) fail(field, `${FIELD_LABELS[field]}必须是正整数。`)
    else params[field] = value
  }
  if (raw.input !== undefined) {
    const value = raw.input
    if (!Array.isArray(value) || value.some((item) => !MODALITIES.includes(item)) || !value.includes('text')) {
      fail('input', '输入只能是 text、image，并且至少要有 text。')
    } else {
      params.input = MODALITIES.filter((item) => value.includes(item))
    }
  }
  if (raw.reasoningEfforts !== undefined) {
    const value = raw.reasoningEfforts
    if (value === false) {
      params.reasoningEfforts = false
    } else if (!isObject(value)) {
      fail('reasoningEfforts', '思考档位只能是 false（不思考），或者一个「档位 → 接口值」的对象。')
    } else {
      const map = {}
      let levels = 0
      let bad = false
      for (const [level, wire] of Object.entries(value)) {
        if (!LEVELS.includes(level)) {
          fail('reasoningEfforts', `「${level}」不是思考档位（可选：${LEVELS.join(' / ')}）。`)
          bad = true
        } else if (wire === null) {
          if (level !== 'off') {
            fail('reasoningEfforts', '只有 off 档可以写 null（表示这个档位不往接口发字段）。')
            bad = true
          } else {
            map.off = null
          }
        } else if (typeof wire !== 'string' || wire.trim() === '') {
          fail('reasoningEfforts', `档位「${level}」的接口值必须是非空字符串。`)
          bad = true
        } else {
          map[level] = wire.trim()
          if (level !== 'off') levels += 1
        }
      }
      if (levels === 0) {
        fail('reasoningEfforts', '至少要有一个 off 以外的档位；不想让它思考，就选「不思考」。')
        bad = true
      }
      if (!bad) params.reasoningEfforts = map
    }
  }
  if (raw.compat !== undefined) {
    const value = raw.compat
    if (!isObject(value)) {
      fail('compat', 'compat 必须是一个对象。')
    } else {
      const compat = {}
      for (const [field, item] of Object.entries(value)) {
        if (!COMPAT_ANY.has(field)) {
          fail('compat', `compat.${field} 不是 DSH 认识的兼容字段。`)
          continue
        }
        if (item === null || item === undefined) {
          fail('compat', `compat.${field} 不能为空；不想要就删掉这个键。`)
          continue
        }
        if (/^(supports|requires|force|allow)/.test(field) && typeof item !== 'boolean') {
          fail('compat', `compat.${field} 只能是 true 或 false。`)
          continue
        }
        if (api !== null && api !== undefined) {
          const offered = COMPAT_OFFERED[api]
          if (offered === undefined) {
            fail('compat', `本插件不认识协议「${api}」，没法判断 compat.${field} 能不能用。`)
            continue
          }
          if (!offered.includes(field)) {
            fail('compat', `compat.${field} 在 ${api} 协议下不可用，DSH 会拒绝这个模型。`)
            continue
          }
        }
        compat[field] = item
      }
      if (Object.keys(compat).length > 0) params.compat = compat
    }
  }
  return errors.length === 0 ? { ok: true, params } : { ok: false, errors }
}

function orderEntry(id, params) {
  const entry = { id }
  for (const field of FIELDS) {
    if (params !== null && params[field] !== undefined) entry[field] = params[field]
  }
  if (params !== null && params.compat !== undefined) entry.compat = params.compat
  return entry
}

const stripId = (entry) => {
  const { id, ...params } = entry
  return params
}

const liveEfforts = (info) => (info?.reasoning === undefined ? [] : info.reasoning.efforts.map((item) => item.id))

/** 配置里每个思考档位实际会发给接口的值（在线探测时逐个验证接口是否接受）。 */
function configuredEffortWires(entry, raw, api) {
  const efforts = entry.reasoningEfforts
  if (efforts === false) return []
  const explicit = isObject(efforts)
  const catalogMap = raw?.thinkingLevelMap
  const identity = IDENTITY_WIRE[api] ?? {}
  const wires = []
  for (const level of LEVELS) {
    let wire
    if (explicit) wire = efforts[level]
    else if (isObject(catalogMap) && level in catalogMap) wire = catalogMap[level]
    else wire = identity[level]
    if (typeof wire === 'string' && wire.length > 0 && !wires.includes(wire)) wires.push(wire)
  }
  return wires.slice(0, 8)
}

/** 判断一个 reasoningEfforts 是否为多档位（区分 effort 型与 toggle 型）。 */
function isMultiEffortMap(efforts) {
  if (!isObject(efforts)) return false
  const nonOff = Object.keys(efforts).filter((k) => k !== 'off')
  return nonOff.length >= 2 || nonOff.some((k) => ['minimal', 'low', 'medium', 'xhigh', 'max'].includes(k))
}

function effortsFor(levelMap, api, format) {
  const map = isObject(levelMap) ? levelMap : {}
  const identity = IDENTITY_WIRE[api]
  if (identity === undefined || UNPINNABLE_FORMATS.includes(format)) {
    return { reason: `${api ?? '未知协议'}${format === undefined ? '' : ` / ${format}`} 格式下，没映射的档位不往接口发字段，没法照原样写进配置` }
  }
  const efforts = {}
  if (map.off !== null) efforts.off = typeof map.off === 'string' ? map.off : null
  for (const level of BASE_LEVELS) {
    const wire = map[level]
    if (wire === null) continue
    if (typeof wire === 'string') efforts[level] = wire
    else efforts[level] = identity[level]
  }
  for (const level of ['xhigh', 'max']) {
    if (typeof map[level] === 'string') efforts[level] = map[level]
  }
  if (BASE_LEVELS.every((level) => efforts[level] === undefined)) return { reason: '这个模型没有可选的思考档位' }
  return { efforts }
}

export function apply(ctx, config) {
  const services = () => ({
    llm: typeof ctx.get === 'function' ? ctx.get('llm') : undefined,
    credentials: typeof ctx.get === 'function' ? ctx.get('credentials') : undefined,
    configEditor: typeof ctx.get === 'function' ? ctx.get('configEditor') : undefined,
    tools: typeof ctx.get === 'function' ? ctx.get('tools') : undefined,
  })

  const exclude = compileExclude(DEFAULT_EXCLUDE.concat(Array.isArray(config?.exclude) ? config.exclude : []))
  const autoProbeEnabled = config?.probe !== false
  const modelsDevEnabled = config?.modelsDev !== false
  const fetchImpl = typeof config?.__fetch === 'function' ? config.__fetch : globalThis.fetch

  // ---- 持久化缓存：snapshots / endpoint-meta / probes -----------------------

  let snapshots = {}
  try {
    const parsed = JSON.parse(readFileSync(snapshotPath(), 'utf8'))
    if (isObject(parsed)) snapshots = parsed
  } catch {
    snapshots = {}
  }

  function saveSnapshots() {
    const path = snapshotPath()
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, JSON.stringify(snapshots, null, 2) + '\n', { mode: 0o600 })
  }

  function mergedSnapshot(provider, entries) {
    const old = new Map((snapshots[provider]?.models ?? []).map((entry) => [entry.id, entry]))
    const merged = new Map(old)
    for (const entry of entries) {
      if (hasParams(entry) || !old.has(entry.id)) merged.set(entry.id, entry)
    }
    return { savedAt: now(), models: [...merged.values()] }
  }

  function remember(provider, entries) {
    snapshots[provider] = mergedSnapshot(provider, entries)
    try {
      saveSnapshots()
    } catch {
      /* 快照写不进去不该拖垮刷新 */
    }
  }

  const snapshotOf = (provider) => (isObject(snapshots[provider]) && Array.isArray(snapshots[provider].models) ? snapshots[provider] : null)

  let endpointMetaCache = loadEndpointMetaCache(homeDir())
  let probeCache = loadProbeCache(homeDir())

  const endpointModelOf = (provider, id) => {
    const prov = endpointMetaCache[provider]
    return isObject(prov?.models) && isObject(prov.models[id]) ? prov.models[id] : undefined
  }

  const probeOf = (provider, id) => getFreshProbe(probeCache, provider, id) ?? undefined

  function recordProbe(provider, id, result) {
    if (!hasProbeSignal(result)) return
    const key = probeKey(provider, id)
    probeCache[key] = mergeProbeRecord(probeCache[key], result)
    saveProbeCache(homeDir(), probeCache)
  }

  /** 在线实测判定「不可用」：retired = 接口提示已下线；forbidden = 当前 Key 或套餐无权使用。 */
  function blockedWhy(provider, id) {
    const record = probeOf(provider, id)
    if (record?.retired === true) return 'retired'
    if (record?.forbidden === true) return 'forbidden'
    return undefined
  }
  const blockedLabel = (why) => (why === 'forbidden' ? '当前 Key 或套餐无权使用' : why === 'retired' ? '接口提示已下线' : undefined)

  /** 不可用的标记超过这个时长，就要先重新实测再作数（套餐升级、模型恢复后能自动加回来）。 */
  const BLOCKED_RECHECK_MS = 24 * 60 * 60 * 1000
  function blockedIsFresh(provider, id) {
    const record = probeOf(provider, id)
    return typeof record?.probedAt === 'string' && Date.now() - Date.parse(record.probedAt) < BLOCKED_RECHECK_MS
  }

  /**
   * 重新实测一批被标记为不可用的模型（每个一次轻量请求）。
   * 返回 { still: Map(id → 'retired' | 'forbidden'), errors: Map(id → 没法确认的原因) }；
   * 接口已经不再拒绝的，顺手清掉缓存里的旧标记。
   */
  async function recheckBlocked(target, apiKey, ids) {
    const still = new Map()
    const errors = new Map()
    if (ids.length === 0) return { still, errors }
    const catalog = await builtinCatalog(target)
    const tasks = ids.map((id) => async (deadline) => {
      const raws = catalogFileOf(target.provider)?.get(id)
      const api = resolveTargetApi(target, raws === undefined ? undefined : raws[0])
      const fresh = await probeModel(target, id, api, apiKey, {
        want: { cap: true, efforts: false, vision: false },
        fetchImpl,
        deadline,
      })
      return { id, fresh }
    })
    let dirty = false
    for (const { id, fresh } of await runProbeBatch(tasks, 3)) {
      const why = fresh.retired === true ? 'retired' : fresh.forbidden === true ? 'forbidden' : undefined
      if (why !== undefined) {
        still.set(id, why)
        if (hasProbeSignal(fresh)) recordProbe(target.provider, id, fresh)
        continue
      }
      // 接口整体被拒（额度用完等）或没拿到答复：没法确认，保留原来的标记
      if (fresh.ok === false || (fresh.errors ?? []).length > 0) {
        errors.set(id, fresh.errors?.[0] ?? fresh.error ?? '没有拿到接口的答复')
        continue
      }
      const record = probeCache[probeKey(target.provider, id)]
      if (record !== undefined) {
        record.retired = undefined
        record.forbidden = undefined
        dirty = true
      }
      if (hasProbeSignal(fresh)) recordProbe(target.provider, id, fresh)
    }
    if (dirty) saveProbeCache(homeDir(), probeCache)
    return { still, errors }
  }

  // ---- 宿主服务与目标 provider ---------------------------------------------

  const requireServices = () => {
    const { llm, configEditor } = services()
    if (llm === undefined || typeof llm.listConfigurableProviders !== 'function' || typeof llm.discoverModels !== 'function') {
      throw new Error('宿主没有 llm 服务，无法刷新模型列表')
    }
    if (configEditor === undefined || typeof configEditor.entries !== 'function' || typeof configEditor.edit !== 'function') {
      throw new Error('宿主没有 configEditor 服务，无法写回模型列表')
    }
    return { llm, configEditor }
  }

  function listTargets() {
    const { llm, configEditor } = requireServices()
    const rows = new Map(configEditor.entries().map((entry) => [entry.options.id, entry]))
    const targets = []
    for (const declared of llm.listConfigurableProviders()) {
      const path = declared.settingsPath
      if (!Array.isArray(path) || path.length !== 2 || path[0] !== 'providers') continue
      const row = rows.get(declared.settingsNs)
      if (row === undefined) continue
      const rowConfig = row.options.config
      const profile = isObject(rowConfig) && isObject(rowConfig.providers) ? rowConfig.providers[declared.provider] : undefined
      if (!isObject(profile)) continue
      const catalogMeta = catalogProviderMeta(declared.provider)
      const baseURL = typeof profile.baseURL === 'string' && profile.baseURL.length > 0
        ? profile.baseURL
        : typeof declared.defaultBaseURL === 'string' && declared.defaultBaseURL.length > 0
          ? declared.defaultBaseURL
          : catalogMeta.baseUrl
      targets.push({
        provider: declared.provider,
        settingsNs: declared.settingsNs,
        baseURL,
        api: typeof profile.api === 'string' && profile.api.length > 0
          ? profile.api
          : catalogMeta.api,
        apiKeyEnv: typeof profile.apiKeyEnv === 'string' && profile.apiKeyEnv.length > 0 ? profile.apiKeyEnv : undefined,
        headers: isObject(profile.headers) ? profile.headers : undefined,
        entries: modelEntries(profile),
      })
    }
    return targets
  }

  async function writeModels(settingsNs, provider, entries) {
    const { configEditor } = requireServices()
    const row = configEditor.entries().find((entry) => entry.options.id === settingsNs)
    if (row === undefined) throw new Error(`找不到配置行 "${settingsNs}"`)
    await configEditor.edit(row, (current) => {
      const providers = isObject(current.providers) ? { ...current.providers } : {}
      const profile = isObject(providers[provider]) ? { ...providers[provider] } : {}
      profile.models = entries
      providers[provider] = profile
      return { ...current, providers }
    })
  }

  async function builtinCatalog(target) {
    const { llm } = requireServices()
    try {
      const models = await llm.discoverModels(target.settingsNs, { provider: target.provider })
      return new Map(
        (Array.isArray(models) ? models : [])
          .filter((model) => isObject(model) && typeof model.id === 'string')
          .map((model) => [model.id, model]),
      )
    } catch {
      return new Map()
    }
  }

  function resolveTargetApi(target, raw) {
    const specProvider = SPECS.providers[target.provider]
    return target.api
      ?? specProvider?.api
      ?? (typeof raw?.api === 'string' ? raw.api : undefined)
      ?? (/anthropic/i.test(target.baseURL ?? '') ? 'anthropic-messages' : 'openai-completions')
  }

  async function discover(target, apiKey) {
    const { llm } = requireServices()
    const order = target.api !== undefined
      ? [target.api]
      : /anthropic/i.test(target.baseURL ?? '')
        ? ['anthropic-messages', 'openai-completions']
        : PROTOCOLS
    let lastError = new Error('没有可用的协议')
    for (const api of order) {
      try {
        const models = await llm.discoverModels(target.settingsNs, {
          baseURL: target.baseURL,
          api,
          ...apiKey === undefined ? {} : { apiKey },
        })
        const ids = (Array.isArray(models) ? models : [])
          .map((model) => (isObject(model) && typeof model.id === 'string' ? model.id : null))
          .filter((id) => typeof id === 'string' && id.length > 0)
        if (ids.length > 0) return { api, ids }
        lastError = new Error(`${api}：接口返回 0 个模型`)
      } catch (cause) {
        lastError = cause instanceof Error ? cause : new Error(String(cause))
      }
    }
    throw lastError
  }

  async function resolveKey(target) {
    const { credentials } = services()
    if (target.apiKeyEnv === undefined || credentials === undefined || typeof credentials.resolve !== 'function') return undefined
    const resolved = await credentials.resolve(target.apiKeyEnv)
    const value = isObject(resolved) && typeof resolved.value === 'string' ? resolved.value.trim() : ''
    return value.length > 0 ? value : undefined
  }

  const targetOrFail = (provider) => {
    const target = listTargets().find((candidate) => candidate.provider === provider)
    if (target === undefined) throw new Error('这个 provider 已不在配置里')
    return target
  }

  /** 拉取并缓存这家 provider 的 /models 原始元数据（例如 Kimi 给的完整字段）。失败静默忽略。 */
  async function refreshEndpointMetaFor(target, apiKey, forcedApi) {
    if (target.baseURL === undefined) return
    const api = forcedApi ?? resolveTargetApi(target)
    const meta = await fetchEndpointMeta(target, apiKey, api, { fetchImpl })
    if (meta !== null && Object.keys(meta.models).length > 0) {
      endpointMetaCache[target.provider] = meta
      saveEndpointMetaCache(homeDir(), endpointMetaCache)
    }
  }

  // ---- 多来源上下文与字段合并 -----------------------------------------------

  const inputOf = (known) => {
    const input = (Array.isArray(known.inputModalities) ? known.inputModalities : []).filter((item) => MODALITIES.includes(item))
    return input.length > 0 ? input : undefined
  }

  async function modelContext(target, entry, catalog, snapshot, modelsDevCache) {
    const specProvider = SPECS.providers[target.provider]
    const spec = specProvider?.models?.[entry.id]
    const raws = catalogFileOf(target.provider)?.get(entry.id)
    const preferredApi = target.api ?? specProvider?.api
    const raw = raws === undefined ? undefined : raws.find((item) => item.api === preferredApi) ?? raws[0]
    const api = resolveTargetApi(target, raw)
    const rawFormat = compatOf(raw, api)?.thinkingFormat
    const format = typeof rawFormat === 'string' ? rawFormat : specProvider?.format
    const known = catalog.get(entry.id) ?? (raw === undefined
      ? undefined
      : { id: entry.id, name: raw.name, contextWindow: raw.contextWindow, maxTokens: raw.maxTokens, inputModalities: raw.input })
    const endpoint = endpointModelOf(target.provider, entry.id)
    const dev = modelsDevEnabled && modelsDevCache !== null ? lookupModelsDev(modelsDevCache, target, entry.id) : null
    const other = lookupOtherCatalog(target.provider, entry.id)
    const probe = probeOf(target.provider, entry.id)

    let info
    let infoError
    const { llm } = requireServices()
    if (typeof llm.resolveModelInfo !== 'function') {
      infoError = '宿主的 llm 服务不支持解析单个模型'
    } else {
      try {
        info = await llm.resolveModelInfo(target.provider, entry.id)
      } catch (cause) {
        infoError = message(cause)
      }
    }
    const saved = (snapshot?.models ?? []).find((item) => item.id === entry.id)
    return {
      provider: target.provider,
      known,
      raw,
      spec,
      endpoint,
      dev: dev ?? undefined,
      other: other ?? undefined,
      probe,
      api,
      format,
      info,
      infoError,
      saved: saved !== undefined && hasParams(saved) ? saved : undefined,
    }
  }

  /**
   * 合并非思考档位字段（name / contextWindow / maxTokens / input / compat）。
   * 优先级：snapshot > endpoint > spec > catalog > dev > catalog-other > probe（对 input，probe.image=true 优先于静态来源；对 maxTokens，最后用 probe.maxTokensCap 夹紧取较小值）。
   */
  function resolveFields(entry, c) {
    const values = {}
    const from = {}
    const hints = []
    const put = (field, value, source) => {
      if (entry[field] !== undefined || values[field] !== undefined || value === undefined || value === null) return false
      values[field] = value
      from[field] = source
      return true
    }

    // 1. snapshot
    if (c.saved !== undefined) {
      for (const field of ['name', 'contextWindow', 'maxTokens', 'input']) put(field, c.saved[field], 'snapshot')
      put('compat', c.saved.compat, 'snapshot')
    }
    // 2. endpoint
    if (c.endpoint !== undefined) {
      put('name', c.endpoint.name !== entry.id ? c.endpoint.name : undefined, 'endpoint')
      put('contextWindow', c.endpoint.contextWindow, 'endpoint')
      put('maxTokens', c.endpoint.maxTokens, 'endpoint')
      put('input', c.endpoint.input, 'endpoint')
    }
    // 2.5. probe.image === true 对 input 的优先级高于 spec / catalog / dev / catalog-other
    if (c.probe?.image === true) {
      put('input', ['text', 'image'], 'probe')
    }
    // 3. spec
    if (c.spec !== undefined) {
      put('name', c.spec.name !== entry.id ? c.spec.name : undefined, 'spec')
      for (const field of ['contextWindow', 'maxTokens', 'input']) put(field, c.spec[field], 'spec')
    }
    // 4. catalog (own)
    if (c.known !== undefined) {
      put('name', c.known.name !== entry.id ? c.known.name : undefined, 'catalog')
      put('contextWindow', c.known.contextWindow, 'catalog')
      put('maxTokens', c.known.maxTokens, 'catalog')
      put('input', inputOf(c.known), 'catalog')
    }
    // 5. models.dev
    if (c.dev !== undefined) {
      put('name', c.dev.name !== entry.id ? c.dev.name : undefined, 'dev')
      put('contextWindow', c.dev.contextWindow, 'dev')
      put('maxTokens', c.dev.maxTokens, 'dev')
      put('input', c.dev.input, 'dev')
    }
    // 6. catalog-other
    if (c.other !== undefined) {
      put('name', c.other.name !== entry.id ? c.other.name : undefined, 'catalog-other')
      put('contextWindow', c.other.contextWindow, 'catalog-other')
      put('maxTokens', c.other.maxTokens, 'catalog-other')
      put('input', c.other.input, 'catalog-other')
    }
    // 7. probe 兜底（maxTokensCap、以及没有静态来源时的 image=false）
    if (c.probe?.maxTokensCap !== undefined) {
      if (entry.maxTokens === undefined) {
        if (values.maxTokens === undefined) {
          put('maxTokens', c.probe.maxTokensCap, 'probe')
        } else if (c.probe.maxTokensCap < values.maxTokens) {
          hints.push(`实测接口最大输出上限 ${c.probe.maxTokensCap.toLocaleString('en-US')} 小于${SOURCE_LABELS[from.maxTokens] ?? from.maxTokens}的 ${values.maxTokens.toLocaleString('en-US')}，已按实测上限写`)
          values.maxTokens = c.probe.maxTokensCap
          from.maxTokens = 'probe'
        }
      }
    }
    if (c.probe?.image === false && entry.input === undefined) {
      if (values.input === undefined) {
        put('input', ['text'], 'probe')
      } else if (values.input.includes('image')) {
        hints.push(`${SOURCE_LABELS[from.input] ?? from.input}标注支持图片，但在线实测未能识别图片（${c.probe.visionNote ?? '未通过'}），建议在模型设置里核对`)
      }
    }

    return { values, from, hints }
  }

  /** 为没有内置目录条目的模型补充 compat（snapshot > spec > 同家目录众数）。 */
  function resolveCompat(entry, next, c, values, from) {
    if (c.known !== undefined) return // 目录里已有的模型，compat 跟着目录走
    const specCompat = isObject(c.spec?.compat) && isObject(c.spec.compat[c.api]) ? c.spec.compat[c.api] : undefined
    const wantsMulti = next.reasoningEfforts === undefined ? undefined : isMultiEffortMap(next.reasoningEfforts)
    const siblingCompat = specCompat === undefined ? inferSiblingCompat(c.provider, c.api, wantsMulti) : undefined
    const chosen = specCompat ?? siblingCompat
    const chosenSource = specCompat !== undefined ? 'spec' : 'sibling'
    if (chosen === undefined) return
    const current = entry.compat ?? values.compat
    if (current === undefined) {
      next.compat = chosen
      from.compat = chosenSource
    } else if (isObject(current)) {
      const merged = { ...current }
      let added = false
      for (const [key, value] of Object.entries(chosen)) {
        if (merged[key] === undefined) {
          merged[key] = value
          added = true
        }
      }
      if (added) {
        next.compat = merged
        from.compat = chosenSource
      }
    }
  }

  /**
   * 决定一个模型的思考档位（只有配置里未写时才调用）。
   * 返回 { efforts, source, strictLiveMatch, note? } | { skip: true, reason?, note? } | { error: string }
   */
  function resolveEfforts(c) {
    // 1. 快照
    if (c.saved?.reasoningEfforts !== undefined) {
      return { efforts: c.saved.reasoningEfforts, source: 'snapshot', strictLiveMatch: false }
    }
    // 2. 接口元数据
    if (c.endpoint?.reasoningEfforts !== undefined) {
      return { efforts: c.endpoint.reasoningEfforts, source: 'endpoint', strictLiveMatch: false }
    }
    // 3. 官方规格表（目录里没有时）
    if (c.known === undefined && c.spec?.reasoningEfforts !== undefined) {
      return { efforts: c.spec.reasoningEfforts, source: 'spec', strictLiveMatch: false }
    }
    // 4. DSH 内置目录（严格与当前解析出的档位核对）
    if (c.known !== undefined) {
      if (c.info === undefined) {
        return { skip: true, pendingPostWrite: true }
      }
      if (c.info.reasoning === undefined) {
        return { efforts: false, source: 'catalog', strictLiveMatch: true }
      }
      const decided = effortsFor(c.raw?.thinkingLevelMap, c.api, c.format)
      if (decided.reason !== undefined) {
        return { error: `思考档位没补：${decided.reason}` }
      }
      const want = Object.keys(decided.efforts)
      const live = liveEfforts(c.info)
      if (!sameSet(want, live)) {
        return { error: `思考档位没补：按内置目录算出的档位（${want.join(' / ') || '无'}）与现在生效的（${live.join(' / ') || '无'}）对不上` }
      }
      return { efforts: decided.efforts, source: 'catalog', strictLiveMatch: true }
    }
    // 5. models.dev
    if (c.dev?.reasoningEfforts !== undefined) {
      return { efforts: c.dev.reasoningEfforts, source: 'dev', strictLiveMatch: false }
    }
    // 6. 其他厂商目录同名模型
    if (c.other?.reasoningEfforts !== undefined) {
      return { efforts: c.other.reasoningEfforts, source: 'catalog-other', strictLiveMatch: false }
    }
    // 7. 在线探测
    if (Array.isArray(c.probe?.efforts) && c.probe.efforts.length > 0) {
      const mapped = effortsListToMap(c.probe.efforts)
      if (mapped !== undefined) return { efforts: mapped, source: 'probe', strictLiveMatch: false }
    }
    if (c.probe?.thinking === true) {
      return {
        efforts: { low: 'low', medium: 'medium', high: 'high' },
        source: 'probe',
        strictLiveMatch: false,
        note: '在线实测确认该模型会思考，但接口未枚举档位，暂按通用档位（low / medium / high）填写；如需调整可点「手动填写」',
      }
    }
    // 绝不因为实测未见到思考而写 false（自适应思考模型用 "hi" 可能不触发思考）
    if (c.probe?.thinking === false) {
      return { skip: true, probedNoThinking: true, note: '在线实测未见思考输出，暂按不思考处理；如果它支持思考可点「手动填写」' }
    }
    return { skip: true }
  }

  /** 计算单个条目的补参数方案；已有的键绝不改动。 */
  function fillEntry(entry, c) {
    const next = { ...entry }
    const resolved = resolveFields(entry, c)
    const fields = Object.keys(resolved.values)
    const from = { ...resolved.from }
    const hints = [...resolved.hints]
    Object.assign(next, resolved.values)

    let fillError
    let strictBeforeEfforts = false
    let effortMeta = null
    if (next.reasoningEfforts === undefined) {
      const dec = resolveEfforts(c)
      effortMeta = dec
      if (dec.error !== undefined) {
        fillError = dec.error
      } else if (dec.efforts !== undefined) {
        next.reasoningEfforts = dec.efforts
        fields.push('reasoningEfforts')
        from.reasoningEfforts = dec.source
        strictBeforeEfforts = dec.strictLiveMatch === true
        if (dec.note) hints.push(dec.note)
      } else if (dec.note) {
        hints.push(dec.note)
      }
    }

    // 思考档位决定后再推断 compat（这样知道它是不是多档位模型）
    const beforeCompat = next.compat
    resolveCompat(entry, next, c, resolved.values, from)
    if (next.compat !== beforeCompat && !fields.includes('compat')) {
      fields.push('compat')
    }

    if (fields.length === 0) {
      return fillError === undefined && hints.length === 0
        ? null
        : { entry, fields: [], from: {}, fillError, hints, strictBeforeEfforts, effortMeta }
    }
    const checked = validateParams(stripId(next), c.api)
    if (!checked.ok) {
      return { error: `参数过不了校验：${checked.errors.map((item) => item.message).join(' ')}` }
    }
    return {
      entry: orderEntry(entry.id, checked.params),
      fields,
      from,
      fillError,
      hints,
      strictBeforeEfforts,
      effortMeta,
    }
  }

  /**
   * 对比已配置的值与最新实测结果。
   * diffs：按当前配置去用会出错的冲突（配置的最大输出高于接口上限、配置的档位接口不接受、图片能力不符）。
   * notes：仅供参考、不用改的信息（接口上限比配置高、接口还接受更多档位）。
   */
  function computeProbeDiffs(entry, c) {
    const probe = c.probe
    // 已下线的模型测不完整，不再拿实测值和配置比
    if (probe === undefined || probe.retired === true || probe.forbidden === true) return { diffs: [], notes: [] }
    const diffs = []
    const notes = []

    // 1. maxTokens 上限：配置高于上限发请求会报 400；低于上限是正常留余量，只作参考
    const cfgMax = entry.maxTokens ?? c.info?.defaultMaxTokens
    if (probe.maxTokensCap !== undefined && cfgMax !== undefined && cfgMax !== probe.maxTokensCap) {
      const over = cfgMax > probe.maxTokensCap
      ;(over ? diffs : notes).push({
        field: 'maxTokens',
        severity: over ? 'error' : 'info',
        configured: cfgMax,
        probed: probe.maxTokensCap,
        suggestedParams: { maxTokens: probe.maxTokensCap },
        reason: over
          ? `配置的最大输出（${cfgMax.toLocaleString('en-US')}）高于实测上限（${probe.maxTokensCap.toLocaleString('en-US')}），发请求会报 400`
          : `接口允许的最大输出是 ${probe.maxTokensCap.toLocaleString('en-US')}，当前配置 ${cfgMax.toLocaleString('en-US')}（留余量是正常的；调大后留给上下文的余量会变小）`,
      })
    }

    // 2. input 图片模态对比
    if (typeof probe.image === 'boolean') {
      const cfgInput = Array.isArray(entry.input) ? entry.input : (Array.isArray(c.info?.inputModalities) ? c.info.inputModalities : ['text'])
      const cfgHasImg = cfgInput.includes('image')
      if (probe.image && !cfgHasImg) {
        diffs.push({
          field: 'input',
          severity: 'warn',
          configured: cfgInput,
          probed: ['text', 'image'],
          suggestedParams: { input: ['text', 'image'] },
          reason: `实测支持图片输入（${probe.visionNote ?? '双色认图通过'}），但当前配置仅文本`,
        })
      } else if (!probe.image && cfgHasImg) {
        diffs.push({
          field: 'input',
          severity: 'warn',
          configured: cfgInput,
          probed: ['text'],
          suggestedParams: { input: ['text'] },
          reason: `当前配置含图片输入，但在线实测未通过（${probe.visionNote ?? '未识别'}）`,
        })
      }
    }

    // 3. reasoningEfforts 对比
    if (Array.isArray(probe.efforts) && probe.efforts.length > 0) {
      const probedMap = effortsListToMap(probe.efforts)
      if (probedMap !== undefined) {
        const cfgEff = entry.reasoningEfforts
        const cfgKeys = cfgEff === false ? [] : isObject(cfgEff) ? Object.keys(cfgEff) : liveEfforts(c.info)
        const probedKeys = Object.keys(probedMap)
        if (cfgKeys.length === 0) {
          diffs.push({
            field: 'reasoningEfforts',
            severity: 'warn',
            configured: cfgEff ?? false,
            probed: probedMap,
            suggestedParams: { reasoningEfforts: probedMap },
            reason: `接口支持思考档位（${probedKeys.join(' / ')}），当前配置为不思考`,
          })
        } else if (!sameSet(cfgKeys, probedKeys)) {
          const explicit = cfgEff !== false && isObject(cfgEff)
          // 没写进配置的档位：宿主用内置目录的 thinkingLevelMap 发，目录里也没有就按协议发档位名
          const identity = IDENTITY_WIRE[c.api] ?? {}
          const catalogMap = c.raw?.thinkingLevelMap
          const wireOf = (level) => {
            if (explicit) return cfgEff[level]
            if (isObject(catalogMap) && level in catalogMap) return catalogMap[level]
            return identity[level]
          }
          const listed = new Set([...probedKeys, ...Object.values(probedMap)])
          // 接口报错里列出的允许值不一定全（MiniMax 接受 minimal 但不列出）：
          // 只有探测时逐个发过、真被接口拒绝的档位才算冲突
          const rejectedWires = (Array.isArray(probe.rejectedEfforts) ? probe.rejectedEfforts : [])
            .map((item) => (isObject(item) ? item.effort : item))
          const rejectedLevels = cfgKeys.filter((level) => typeof wireOf(level) === 'string' && rejectedWires.includes(wireOf(level)))
          const extra = probedKeys.filter((level) => !cfgKeys.includes(level))
          if (rejectedLevels.length > 0) {
            const kept = cfgKeys.filter((level) => !rejectedLevels.includes(level))
            diffs.push({
              field: 'reasoningEfforts',
              severity: 'warn',
              configured: cfgEff ?? cfgKeys,
              probed: probedMap,
              suggestedParams: {
                reasoningEfforts: kept.length === 0
                  ? false
                  : Object.fromEntries(kept.map((level) => [level, wireOf(level) ?? null])),
              },
              reason: `当前配置的思考档位「${rejectedLevels.join(' / ')}」接口实测拒绝（接口列出的是：${probedKeys.join(' / ')}）`,
            })
          } else {
            // 建议值 = 保留现有档位，只补上接口额外接受的档位
            const parts = []
            if (extra.length > 0) parts.push(`接口还接受更多档位：${extra.join(' / ')}`)
            const notListed = cfgKeys.filter((level) => typeof wireOf(level) === 'string' && !listed.has(wireOf(level)))
            if (notListed.length > 0) {
              parts.push(`接口报错没有列出当前配置的「${notListed.join(' / ')}」${Array.isArray(probe.rejectedEfforts) ? '，逐个实测接口接受' : '（没有逐个实测，以实际能否使用为准）'}`)
            }
            const merged = {}
            for (const level of cfgKeys) merged[level] = wireOf(level) ?? null
            for (const level of extra) merged[level] = probedMap[level]
            notes.push({
              field: 'reasoningEfforts',
              severity: 'info',
              configured: cfgEff ?? cfgKeys,
              probed: probedMap,
              ...(extra.length > 0 ? { suggestedParams: { reasoningEfforts: merged } } : {}),
              reason: `${parts.join('；')}（现有档位不用改）`,
            })
          }
        }
      }
    } else if (probe.thinking === true && entry.reasoningEfforts === false) {
      diffs.push({
        field: 'reasoningEfforts',
        severity: 'warn',
        configured: false,
        probed: { low: 'low', medium: 'medium', high: 'high' },
        suggestedParams: { reasoningEfforts: { low: 'low', medium: 'medium', high: 'high' } },
        reason: '当前配置为「不思考」，但在线实测返回了思考输出',
      })
    }

    return { diffs, notes }
  }

  /** 判断补完之后仍然缺、需要提醒用户手动填的字段。 */
  function missingFieldsAfter(finalEntry, c, outcome) {
    const missing = []
    for (const field of ['contextWindow', 'maxTokens', 'input', 'reasoningEfforts']) {
      if (finalEntry[field] !== undefined) continue
      if (field === 'reasoningEfforts') {
        // 明确不思考、或实测未见思考、或等待两步刷新再补目录档位 → 不标为硬缺项
        const knownNoThink = c.known !== undefined && c.info !== undefined && c.info.reasoning === undefined
        const pendingPostWrite = outcome?.effortMeta?.pendingPostWrite === true
        const probedQuiet = outcome?.effortMeta?.probedNoThinking === true
        const hasStaticNoThink = c.endpoint?.reasoningEfforts === false || c.dev?.reasoningEfforts === false
        if (knownNoThink || pendingPostWrite || probedQuiet || hasStaticNoThink) continue
        // 如果 DSH 当前不在思考且也没有任何信号说它思考，只在完全陌生模型时提醒（通过 note）
        if (c.info === undefined || c.info.reasoning === undefined) {
          if (c.probe?.thinking === true || c.endpoint?.reasoningSupported === true || c.dev?.reasoningSupported === true) {
            missing.push(field)
          }
          continue
        }
        missing.push(field)
      } else {
        missing.push(field)
      }
    }
    return missing
  }

  async function planFill(target, entries, beforeIds, modelsDevCache) {
    const catalog = await builtinCatalog(target)
    const snapshot = snapshotOf(target.provider)
    const plan = new Map()
    const failed = new Map()
    const states = new Map()
    const missing = new Map()
    const contexts = new Map()
    const next = []
    for (const entry of entries) {
      const c = await modelContext(target, entry, catalog, snapshot, modelsDevCache)
      contexts.set(entry.id, c)
      states.set(entry.id, { infoError: (beforeIds === null || beforeIds.has(entry.id)) ? c.infoError : undefined })
      const outcome = fillEntry(entry, c)
      const final = outcome === null || outcome.error !== undefined ? entry : outcome.entry
      const left = missingFieldsAfter(final, c, outcome)
      if (left.length > 0) missing.set(entry.id, left)
      if (outcome === null) {
        next.push(entry)
        continue
      }
      if (outcome.error !== undefined) {
        next.push(entry)
        failed.set(entry.id, outcome.error)
        continue
      }
      if (outcome.fillError !== undefined) failed.set(entry.id, outcome.fillError)
      if (outcome.fields.length > 0) {
        plan.set(entry.id, {
          fields: outcome.fields,
          from: outcome.from,
          add: stripId(outcome.entry),
          before: c.info,
          strictBeforeEfforts: outcome.strictBeforeEfforts === true,
        })
      }
      next.push(outcome.entry)
    }
    return { entries: next, plan, failed, states, missing, contexts }
  }

  /** 自动探测补完静态来源后仍然缺 maxTokens / input / reasoningEfforts 的模型。 */
  async function autoProbeForPlan(target, apiKey, planned) {
    if (!autoProbeEnabled || target.baseURL === undefined) return { probed: [], changed: false }
    const jobs = []
    for (const entry of planned.entries) {
      const c = planned.contexts.get(entry.id)
      if (c === undefined) continue
      const cached = probeOf(target.provider, entry.id)
      if (cached?.retired === true || cached?.forbidden === true) continue
      const needCap = entry.maxTokens === undefined && cached?.maxTokensCap === undefined
      const needVision = entry.input === undefined && typeof cached?.image !== 'boolean'
      const needEfforts = entry.reasoningEfforts === undefined
        && !(c.known !== undefined && c.info !== undefined && c.info.reasoning === undefined)
        && cached?.efforts === undefined
        && cached?.thinking === undefined
      if (!needCap && !needVision && !needEfforts) continue
      jobs.push({
        id: entry.id,
        api: c.api,
        want: { cap: needCap, efforts: needEfforts, vision: needVision },
      })
    }
    if (jobs.length === 0) return { probed: [], changed: false }
    const tasks = jobs.map((job) => async (deadline) => {
      const res = await probeModel(target, job.id, job.api, apiKey, { want: job.want, fetchImpl, deadline })
      if (hasProbeSignal(res)) recordProbe(target.provider, job.id, res)
      return { id: job.id, ...res }
    })
    const results = await runProbeBatch(tasks, 3)
    const changed = results.some((r) => hasProbeSignal(r))
    return { probed: results, changed }
  }

  const filledOf = (plan) => [...plan].map(([id, item]) => ({ id, fields: item.fields, from: item.from }))
  const failedOf = (failed) => [...failed].map(([id, error]) => ({ id, error }))
  const missingOf = (missing) => [...missing].map(([id, fields]) => ({ id, fields }))

  // ---- 写入核对与回滚 -------------------------------------------------------

  async function verifyWritten(target, entries, plan, states) {
    const { llm } = requireServices()
    if (typeof llm.resolveModelInfo !== 'function') {
      return plan.size === 0 ? null : '宿主的 llm 服务不支持解析单个模型，没法核对写入结果'
    }
    const check = async (entry) => {
      const id = entry.id
      let info
      try {
        info = await llm.resolveModelInfo(target.provider, id)
      } catch (cause) {
        return states.get(id)?.infoError === undefined ? `「${id}」写入后被 DSH 拒绝：${message(cause)}` : null
      }
      const item = plan.get(id)
      if (item === undefined) return null
      const add = item.add
      if (add.name !== undefined && info.name !== add.name) return `「${id}」的名称没生效`
      if (add.contextWindow !== undefined && info.context?.contextWindow !== add.contextWindow) return `「${id}」的上下文窗口没生效`
      if (add.input !== undefined && !sameSet(info.inputModalities ?? [], add.input)) return `「${id}」的输入模态没生效`
      if (add.maxTokens !== undefined && info.defaultMaxTokens !== add.maxTokens) return `「${id}」的最大输出没生效`
      if (add.reasoningEfforts !== undefined) {
        const want = add.reasoningEfforts === false ? [] : Object.keys(add.reasoningEfforts)
        if (!sameSet(liveEfforts(info), want)) return `「${id}」的思考档位没按写入的生效`
        if (item.strictBeforeEfforts === true && item.before?.reasoning !== undefined && !sameSet(liveEfforts(item.before), want)) {
          return `「${id}」补上思考档位后，可选档位变了`
        }
      }
      return null
    }
    const sweep = async () => {
      for (const entry of entries) {
        const problem = await check(entry)
        if (problem !== null) return problem
      }
      return null
    }
    let problem = await sweep()
    for (let attempt = 0; problem !== null && attempt < 10; attempt += 1) {
      await sleep(150)
      problem = await sweep()
    }
    return problem
  }

  async function commit(target, entries, plan, states, saveSnapshot = true) {
    const before = target.entries
    if (saveSnapshot) remember(target.provider, before)
    try {
      await writeModels(target.settingsNs, target.provider, entries)
    } catch (cause) {
      return { ok: false, error: `写回配置失败：${message(cause)}` }
    }
    const problem = await verifyWritten(target, entries, plan, states)
    if (problem === null) return { ok: true }
    let rolledBack = true
    try {
      await writeModels(target.settingsNs, target.provider, before)
    } catch {
      rolledBack = false
    }
    return {
      ok: false,
      error: `写入后核对不通过：${problem}。${rolledBack ? '已恢复成写入前的配置。' : '恢复原配置也失败了，请到模型设置里检查。'}`,
    }
  }

  async function commitRefresh(target, entries, planned, modelsDevCache) {
    const first = await commit(target, entries, planned.plan, planned.states)
    if (!first.ok) return first
    const filled = filledOf(planned.plan)
    const fillFailed = failedOf(planned.failed)
    const current = targetOrFail(target.provider)
    const second = await planFill(current, current.entries, null, modelsDevCache)
    if (second.plan.size === 0) return { ok: true, filled, fillFailed, missing: missingOf(second.missing) }
    const done = await commit(current, second.entries, second.plan, second.states, false)
    if (done.ok) {
      return { ok: true, filled: filled.concat(filledOf(second.plan)), fillFailed: failedOf(second.failed), missing: missingOf(second.missing) }
    }
    return {
      ok: true,
      filled,
      fillFailed: fillFailed.concat(failedOf(second.failed)),
      missing: missingOf(planned.missing),
      warning: `列表已刷新；之后补参数没通过核对，这一步已撤回：${done.error}`,
    }
  }

  // ---- 核心操作：refresh / preview / fill / probe / set / restore -----------

  async function refreshOne(provider, dry = false) {
    const kind = dry ? 'preview' : 'refresh'
    let target
    try {
      target = targetOrFail(provider)
    } catch (cause) {
      return { kind, provider, ok: false, error: message(cause) }
    }
    if (target.baseURL === undefined) {
      return { kind, provider, ok: false, error: '没有可用的 baseURL（配置和内置目录都没给）' }
    }
    const key = await resolveKey(target)
    const base = { provider, api: undefined, baseURL: target.baseURL, keyConfigured: key !== undefined }
    let found
    try {
      found = await discover(target, key)
    } catch (cause) {
      return { kind, ...base, ok: false, error: message(cause) }
    }
    // 顺手拉取原始 /models 元数据（如 Kimi 字段）与 models.dev
    await Promise.all([
      refreshEndpointMetaFor(target, key, found.api),
      modelsDevEnabled ? loadModelsDev(homeDir(), { fetchRemote: true, fetchImpl }) : Promise.resolve(null),
    ])
    const modelsDevCache = modelsDevEnabled ? readModelsDevCache(homeDir()) : null

    const previous = new Map(target.entries.map((entry) => [entry.id, entry]))
    const before = target.entries.map((entry) => entry.id)
    // 在线实测已下线 / 当前 Key 无权使用的模型不自动加进列表（已经在列表里的不动，交给「清理不可用模型」）；
    // 标记超过一天的先重新实测一次，接口不再拒绝了就照常加回来
    const listed = found.ids.filter((id) => !exclude.some((re) => re.test(id)))
    const flaggedNew = listed.filter((id) => !before.includes(id) && blockedWhy(provider, id) !== undefined)
    const skip = new Set(flaggedNew.filter((id) => dry || blockedIsFresh(provider, id)))
    let recheckNote
    if (skip.size < flaggedNew.length && target.baseURL !== undefined && fetchImpl !== undefined) {
      const stale = flaggedNew.filter((id) => !skip.has(id))
      const again = await recheckBlocked(target, key, stale)
      for (const id of again.still.keys()) skip.add(id)
      for (const id of again.errors.keys()) skip.add(id)
      const first = again.errors.values().next()
      if (!first.done) recheckNote = `重新实测没有成功（${first.value}），这些模型暂时也没有加回来。`
    }
    const ids = listed.filter((id) => !skip.has(id))
    const kept = ids.map((id) => (previous.has(id) ? { ...previous.get(id), id } : { id }))
    let planned
    try {
      planned = await planFill(target, kept, new Set(before), modelsDevCache)
      if (!dry) {
        const auto = await autoProbeForPlan(target, key, planned)
        if (auto.changed) {
          planned = await planFill(target, kept, new Set(before), modelsDevCache)
        }
      }
    } catch (cause) {
      return { kind, ...base, api: found.api, ok: false, error: message(cause) }
    }
    const entries = planned.entries
    const sources = classifyEntries(entries, await builtinCatalog(target))
    const result = {
      kind,
      ...base,
      api: found.api,
      ok: true,
      before,
      after: ids,
      added: ids.filter((id) => !before.includes(id)),
      removed: before.filter((id) => !ids.includes(id)),
      skipped: [...skip].map((id) => ({ id, reason: blockedLabel(blockedWhy(provider, id)) ?? '在线实测不可用' })),
      skippedNote: recheckNote,
      // 仍在列表里、但在线实测已下线 / 无权使用的模型：可以用 prune 清掉
      unusable: ids
        .filter((id) => before.includes(id) && blockedWhy(provider, id) !== undefined)
        .map((id) => ({ id, reason: blockedLabel(blockedWhy(provider, id)) })),
      bare: kept.filter((entry) => !hasParams(entry)).map((entry) => entry.id),
      keptParams: entries.filter(hasParams).map((entry) => entry.id),
      noParams: entries.filter((entry) => !hasParams(entry)).map((entry) => entry.id),
      sources,
      builtin: idsWithSource(sources, 'builtin'),
      fallback: idsWithSource(sources, 'fallback'),
      willFill: filledOf(planned.plan),
      fillFailed: failedOf(planned.failed),
      missing: missingOf(planned.missing),
    }
    if (dry) return { ...result, restorable: restorableIds(entries, mergedSnapshot(provider, target.entries)) }
    const committed = await commitRefresh(target, entries, planned, modelsDevCache)
    if (!committed.ok) return { ...result, ok: false, error: committed.error }
    return {
      ...result,
      filled: committed.filled,
      fillFailed: committed.fillFailed,
      missing: committed.missing,
      warning: committed.warning,
      restorable: restorableIds(targetOrFail(provider).entries, snapshotOf(provider)),
    }
  }

  async function fillOne(provider) {
    let target
    try {
      target = targetOrFail(provider)
    } catch (cause) {
      return { kind: 'fill', provider, ok: false, error: message(cause) }
    }
    const key = await resolveKey(target)
    await Promise.all([
      refreshEndpointMetaFor(target, key),
      modelsDevEnabled ? loadModelsDev(homeDir(), { fetchRemote: true, fetchImpl }) : Promise.resolve(null),
    ])
    const modelsDevCache = modelsDevEnabled ? readModelsDevCache(homeDir()) : null

    let planned
    let probed = []
    try {
      planned = await planFill(target, target.entries, null, modelsDevCache)
      const auto = await autoProbeForPlan(target, key, planned)
      probed = auto.probed
      if (auto.changed) {
        planned = await planFill(target, target.entries, null, modelsDevCache)
      }
    } catch (cause) {
      return { kind: 'fill', provider, ok: false, error: message(cause) }
    }
    const result = {
      kind: 'fill',
      provider,
      api: target.api ?? null,
      baseURL: target.baseURL ?? null,
      fillFailed: failedOf(planned.failed),
      missing: missingOf(planned.missing),
      probedCount: probed.length,
    }
    if (planned.plan.size === 0) return { ...result, ok: true, filled: [] }
    const committed = await commit(target, planned.entries, planned.plan, planned.states)
    if (!committed.ok) return { ...result, ok: false, filled: [], error: committed.error }
    return { ...result, ok: true, filled: filledOf(planned.plan) }
  }

  /** 显式在线探测：重测这家 provider 全部当前模型的三项能力，更新缓存并报告与配置的差异。 */
  async function probeOne(provider) {
    let target
    try {
      target = targetOrFail(provider)
    } catch (cause) {
      return { kind: 'probe', provider, ok: false, error: message(cause) }
    }
    if (target.baseURL === undefined) {
      return { kind: 'probe', provider, ok: false, error: '没有可用的 baseURL，无法在线探测' }
    }
    const key = await resolveKey(target)
    const catalog = await builtinCatalog(target)
    const snapshot = snapshotOf(provider)
    const modelsDevCache = modelsDevEnabled ? await loadModelsDev(homeDir(), { fetchRemote: true, fetchImpl }) : null
    await refreshEndpointMetaFor(target, key)

    const tasks = target.entries.map((entry) => async (deadline) => {
      const raws = catalogFileOf(provider)?.get(entry.id)
      const raw = raws === undefined ? undefined : raws[0]
      const api = resolveTargetApi(target, raw)
      const res = await probeModel(target, entry.id, api, key, {
        want: { cap: true, efforts: true, vision: true },
        verifyEfforts: configuredEffortWires(entry, raw, api),
        fetchImpl,
        deadline,
      })
      if (hasProbeSignal(res)) recordProbe(provider, entry.id, res)
      return { id: entry.id, ...res }
    })
    const probed = await runProbeBatch(tasks, 3)

    const learned = []
    const diffs = []
    const notes = []
    const errors = []
    for (let i = 0; i < target.entries.length; i += 1) {
      const entry = target.entries[i]
      const r = probed[i]
      if (!r || r.ok === false) {
        errors.push({ id: entry.id, error: r?.error ?? '探测失败', blocked: r?.blocked === true, retired: r?.retired === true, forbidden: r?.forbidden === true })
        continue
      }
      const summary = {}
      if (r.maxTokensCap !== undefined) summary.maxTokensCap = r.maxTokensCap
      if (Array.isArray(r.efforts)) summary.efforts = r.efforts
      if (Array.isArray(r.rejectedEfforts)) summary.rejectedEfforts = r.rejectedEfforts
      if (Array.isArray(r.acceptedEfforts) && r.acceptedEfforts.length > 0) summary.acceptedEfforts = r.acceptedEfforts
      if (typeof r.thinking === 'boolean') summary.thinking = r.thinking
      if (typeof r.image === 'boolean') summary.image = r.image
      if (r.visionNote) summary.visionNote = r.visionNote
      learned.push({ id: entry.id, ...summary })

      const c = await modelContext(target, entry, catalog, snapshot, modelsDevCache)
      const compared = computeProbeDiffs(entry, c)
      for (const diff of compared.diffs) {
        diffs.push({ id: entry.id, ...diff })
      }
      for (const note of compared.notes) {
        notes.push({ id: entry.id, ...note })
      }
    }

    return {
      kind: 'probe',
      provider,
      ok: true,
      tested: target.entries.length,
      retired: errors.filter((e) => e.retired === true).map((e) => e.id),
      forbidden: errors.filter((e) => e.forbidden === true).map((e) => e.id),
      // 整家都被同一个错误拒绝（额度用完 / Key 无效 / 套餐不匹配）时只提示一句
      blockedReason: errors.length > 0 && errors.length === target.entries.length && errors.every((e) => e.blocked === true && e.error === errors[0].error)
        ? errors[0].error
        : undefined,
      learned,
      diffs,
      notes,
      errors,
    }
  }

  /** 手动填写或修改单个模型的参数，经 validateParams 校验 + DSH 核对，失败自动回滚。 */
  async function setOne(provider, id, rawParams) {
    if (typeof provider !== 'string' || provider.length === 0) return { kind: 'set', ok: false, error: '缺少 provider' }
    if (typeof id !== 'string' || id.length === 0) return { kind: 'set', provider, ok: false, error: '缺少模型 id' }
    if (!isObject(rawParams)) return { kind: 'set', provider, id, ok: false, error: 'params 必须是 JSON 对象' }

    let target
    try {
      target = targetOrFail(provider)
    } catch (cause) {
      return { kind: 'set', provider, id, ok: false, error: message(cause) }
    }
    const idx = target.entries.findIndex((entry) => entry.id === id)
    if (idx === -1) return { kind: 'set', provider, id, ok: false, error: `模型「${id}」不在 ${provider} 的当前列表里` }

    const current = target.entries[idx]
    const merged = { ...stripId(current) }
    const changed = []
    for (const [k, v] of Object.entries(rawParams)) {
      if (k === 'id') continue
      if (v === null) {
        if (k in merged) {
          delete merged[k]
          changed.push(k)
        }
      } else {
        merged[k] = v
        changed.push(k)
      }
    }

    const raws = catalogFileOf(provider)?.get(id)
    const api = resolveTargetApi(target, raws?.[0])
    const checked = validateParams(merged, api)
    if (!checked.ok) {
      return {
        kind: 'set',
        provider,
        id,
        ok: false,
        errors: checked.errors,
        error: checked.errors.map((e) => e.message).join(' '),
      }
    }

    const nextEntry = orderEntry(id, checked.params)
    const nextEntries = target.entries.slice()
    nextEntries[idx] = nextEntry

    const plan = new Map([[id, {
      fields: changed,
      from: Object.fromEntries(changed.map((k) => [k, 'config'])),
      add: stripId(nextEntry),
      before: undefined,
      strictBeforeEfforts: false,
    }]])
    const committed = await commit(target, nextEntries, plan, new Map())
    if (!committed.ok) return { kind: 'set', provider, id, ok: false, error: committed.error }
    return { kind: 'set', provider, id, ok: true, changed, entry: nextEntry }
  }

  async function restoreOne(provider) {
    let target
    try {
      target = targetOrFail(provider)
    } catch (cause) {
      return { kind: 'restore', provider, ok: false, error: message(cause) }
    }
    const snapshot = snapshotOf(provider)
    if (snapshot === null) return { kind: 'restore', provider, ok: false, error: '没有这个 provider 的参数快照' }
    const saved = new Map(snapshot.models.map((entry) => [entry.id, entry]))
    const restored = []
    const plan = new Map()
    const entries = target.entries.map((entry) => {
      const old = saved.get(entry.id)
      if (old === undefined || !hasParams(old)) return entry
      const next = { ...old, ...entry, id: entry.id }
      const fields = Object.keys(next).filter((key) => key !== 'id' && entry[key] === undefined)
      if (fields.length === 0) return entry
      restored.push(entry.id)
      plan.set(entry.id, {
        fields,
        from: Object.fromEntries(fields.map((key) => [key, 'snapshot'])),
        add: Object.fromEntries(fields.map((key) => [key, next[key]])),
        before: undefined,
        strictBeforeEfforts: false,
      })
      return next
    })
    const result = { kind: 'restore', provider, restored, savedAt: snapshot.savedAt ?? null }
    if (restored.length === 0) return { ...result, ok: true }
    const committed = await commit(target, entries, plan, new Map())
    return committed.ok ? { ...result, ok: true } : { ...result, ok: false, error: committed.error }
  }

  /**
   * 清理不可用模型：把在线实测已下线 / 当前 Key 无权使用的模型从配置里移除（先存快照）。
   * 移除前逐个重新实测确认；接口整体被拒（额度用完、网络不通）时没法确认，就不移除。
   */
  async function pruneOne(provider) {
    let target
    try {
      target = targetOrFail(provider)
    } catch (cause) {
      return { kind: 'prune', provider, ok: false, error: message(cause) }
    }
    const flagged = target.entries.filter((entry) => blockedWhy(provider, entry.id) !== undefined)
    const result = { kind: 'prune', provider, removed: [], kept: [], unconfirmed: [] }
    if (flagged.length === 0) return { ...result, ok: true }
    if (target.baseURL === undefined || fetchImpl === undefined) {
      return { ...result, ok: false, error: '没法重新实测（没有 baseURL，或当前环境不支持 fetch），没有移除任何模型' }
    }
    const again = await recheckBlocked(target, await resolveKey(target), flagged.map((entry) => entry.id))
    const remove = again.still
    result.removed = flagged.filter((entry) => remove.has(entry.id)).map((entry) => ({ id: entry.id, reason: blockedLabel(remove.get(entry.id)) }))
    result.unconfirmed = [...again.errors].map(([id, error]) => ({ id, error }))
    result.kept = flagged.filter((entry) => !remove.has(entry.id) && !again.errors.has(entry.id)).map((entry) => entry.id)
    if (remove.size === 0) {
      return result.unconfirmed.length === 0
        ? { ...result, ok: true }
        : {
            ...result,
            ok: false,
            error: `没法确认这些模型现在是否可用，没有移除：${result.unconfirmed.map((item) => `「${item.id}」${item.error}`).join('；')}`,
          }
    }
    // 剩下的模型里原本就被 DSH 拒绝的，不算这次移除的账
    const catalog = await builtinCatalog(target)
    const snapshot = snapshotOf(provider)
    const entries = target.entries.filter((entry) => !remove.has(entry.id))
    const states = new Map()
    for (const entry of entries) {
      let infoError
      try {
        infoError = (await modelContext(target, entry, catalog, snapshot, null)).infoError
      } catch {
        infoError = undefined
      }
      states.set(entry.id, { infoError })
    }
    const committed = await commit(target, entries, new Map(), states)
    return committed.ok ? { ...result, ok: true } : { ...result, ok: false, error: committed.error }
  }

  // ---- 队列化执行 -----------------------------------------------------------

  let inflight = null
  let tail = Promise.resolve()
  const sameScope = (a, b) =>
    a === null || b === null ? a === b : a.length === b.length && a.every((item) => b.includes(item))

  function run(operation, only, action) {
    const wanted = Array.isArray(only) && only.length > 0
      ? only.filter((item) => typeof item === 'string' && item.length > 0)
      : null
    if (inflight !== null && inflight.action === action && sameScope(inflight.only, wanted)) return inflight.promise
    const promise = tail.then(() => execute(operation, wanted, action))
    tail = promise.then(() => undefined, () => undefined)
    inflight = { action, only: wanted, promise }
    const settle = () => {
      if (inflight !== null && inflight.promise === promise) inflight = null
    }
    promise.then(settle, settle)
    return promise
  }

  async function execute(operation, wanted, action) {
    const started = Date.now()
    let names
    try {
      names = listTargets().map((target) => target.provider)
    } catch (cause) {
      return { ok: false, error: message(cause), results: [] }
    }
    names = names.filter((item) => wanted === null || wanted.includes(item))
    const results = []
    for (const item of names) results.push(await operation(item))
    const notFound = wanted === null ? [] : wanted.filter((item) => !names.includes(item))
    for (const item of notFound) {
      results.push({ provider: item, ok: false, error: '没有这个已配置的 provider' })
    }
    return { ok: results.every((result) => result.ok), action, at: new Date(started).toISOString(), results }
  }

  const runSerial = (fn, action) => {
    const promise = tail.then(fn)
    tail = promise.then(() => undefined, () => undefined)
    inflight = { action, only: null, promise }
    const settle = () => {
      if (inflight !== null && inflight.promise === promise) inflight = null
    }
    promise.then(settle, settle)
    return promise
  }

  const refresh = (only) => run(refreshOne, only, 'refresh')
  const preview = (only) => run((item) => refreshOne(item, true), only, 'preview')
  const fill = (only) => run(fillOne, only, 'fill')
  const probe = (only) => run(probeOne, only, 'probe')
  const restore = (only) => run(restoreOne, only, 'restore')
  const prune = (only) => run(pruneOne, only, 'prune')
  const setModel = (provider, id, params) => runSerial(() => setOne(provider, id, params), 'set')

  // ---- 状态（只读本地缓存，绝不联网） ----------------------------------------

  function describeEntry(entry, c) {
    const previewRes = fillEntry(entry, c)
    const ok = previewRes !== null && previewRes.error === undefined ? previewRes : null
    const fields = {}
    const fillable = []
    for (const field of FIELDS) {
      if (entry[field] !== undefined) {
        fields[field] = { source: 'config', value: entry[field] }
      } else if (ok !== null && ok.from[field] !== undefined) {
        fields[field] = { source: ok.from[field], value: ok.entry[field] }
        fillable.push(field)
      } else if (field === 'reasoningEfforts' && (
        (c.info !== undefined && c.info.reasoning === undefined && c.known !== undefined)
        || previewRes?.effortMeta?.probedNoThinking === true
      )) {
        fields[field] = { source: 'none' }
      } else {
        fields[field] = { source: 'default', value: field === 'name' ? entry.id : DEFAULTS[field] }
      }
    }
    const finalEntry = ok !== null ? ok.entry : entry
    const missing = missingFieldsAfter(finalEntry, c, previewRes)

    let compat = null
    if (entry.compat !== undefined) {
      compat = { source: 'config', keys: isObject(entry.compat) ? Object.keys(entry.compat) : [], value: entry.compat }
    } else if (ok !== null && ok.from.compat !== undefined) {
      compat = { source: ok.from.compat, keys: Object.keys(ok.entry.compat), value: ok.entry.compat }
    }

    const hints = [...(previewRes?.hints ?? [])]
    if (c.other !== undefined && Object.values(ok?.from ?? {}).includes('catalog-other')) {
      hints.push(`部分参数参考其他厂商目录（${c.other.providers.join('、')}）的同名模型，建议核对`)
    }
    if (c.probe?.retired === true) {
      hints.push('在线实测时接口提示该模型已下线或不可用，建议从列表里移除')
    }
    if (c.probe?.forbidden === true) {
      hints.push('在线实测时接口提示当前 Key 或套餐无权使用该模型，建议从列表里移除')
    }
    let note = hints.length > 0 ? hints.join('；') : undefined
    if (note === undefined && missing.length > 0) {
      note = `以下参数无法自动获取：${missing.map((f) => FIELD_LABELS[f] ?? f).join('、')}；请点「手动填写」补充`
    }

    const { diffs, notes } = computeProbeDiffs(entry, c)

    return {
      id: entry.id,
      bare: !hasParams(entry),
      fields,
      compat,
      fill: fillable,
      fillFrom: [...new Set(fillable.map((field) => fields[field].source))],
      fillError: previewRes === null ? undefined : previewRes.error ?? previewRes.fillError,
      missing,
      diffs,
      notes,
      retired: c.probe?.retired === true,
      forbidden: c.probe?.forbidden === true,
      probe: c.probe === undefined ? null : {
        probedAt: c.probe.probedAt,
        retired: c.probe.retired === true,
        forbidden: c.probe.forbidden === true,
        maxTokensCap: c.probe.maxTokensCap,
        efforts: c.probe.efforts,
        thinking: c.probe.thinking,
        image: c.probe.image,
        visionNote: c.probe.visionNote,
      },
      note,
      error: c.infoError,
    }
  }

  async function statusPayload() {
    let targets
    try {
      requireServices()
      targets = listTargets()
    } catch (cause) {
      return { ok: false, at: now(), error: message(cause) }
    }
    const modelsDevCache = modelsDevEnabled ? readModelsDevCache(homeDir()) : null
    const providers = []
    let catalogReadable = false
    for (const target of targets) {
      const snapshot = snapshotOf(target.provider)
      const catalog = await builtinCatalog(target)
      let catalogFile
      try {
        catalogFile = catalogFileOf(target.provider)
      } catch {
        catalogFile = null
      }
      if (catalogFile !== null) catalogReadable = true
      const sources = classifyEntries(target.entries, catalog)
      const row = {
        provider: target.provider,
        api: target.api ?? null,
        baseURL: target.baseURL ?? null,
        keyConfigured: false,
        builtin: catalog.size,
        catalogFile: catalogFile !== null,
        entries: target.entries.length,
        bare: 0,
        sources: {},
        models: [],
        counts: { fillable: 0, missing: 0, unpinnable: 0, error: 0, diffs: 0 },
        // 在线实测已下线 / 当前 Key 无权使用的模型：界面据此给「清理不可用模型」按钮
        unusable: [],
        snapshot: snapshot === null ? null : { savedAt: snapshot.savedAt, models: snapshot.models.length },
        restorable: restorableIds(target.entries, snapshot),
      }
      for (const item of sources) row.sources[item.source] = (row.sources[item.source] ?? 0) + 1
      try {
        row.keyConfigured = Boolean(await resolveKey(target))
      } catch {
        row.keyConfigured = false
      }
      for (const entry of target.entries) {
        let item
        try {
          item = describeEntry(entry, await modelContext(target, entry, catalog, snapshot, modelsDevCache))
        } catch (cause) {
          item = {
            id: entry.id,
            bare: !hasParams(entry),
            fields: {},
            compat: null,
            fill: [],
            fillFrom: [],
            missing: FIELDS.filter((field) => field !== 'name' && entry[field] === undefined),
            diffs: [],
            notes: [],
            probe: null,
            error: message(cause),
          }
        }
        if (item.bare) row.bare += 1
        if (item.fill.length > 0) row.counts.fillable += 1
        if (item.missing.length > 0) row.counts.missing += 1
        if (item.fillError !== undefined) row.counts.unpinnable += 1
        if (item.error !== undefined) row.counts.error += 1
        if ((item.diffs ?? []).length > 0) row.counts.diffs += item.diffs.length
        row.models.push(item)
      }
      row.unusable = row.models.filter((item) => item.retired === true || item.forbidden === true).map((item) => item.id)
      row.counts.unusable = row.unusable.length
      providers.push(row)
    }
    return {
      ok: true,
      at: now(),
      busy: inflight?.action ?? null,
      exclude: DEFAULT_EXCLUDE.concat(Array.isArray(config?.exclude) ? config.exclude : []),
      snapshotFile: snapshotPath(),
      catalogReadable,
      probeEnabled: autoProbeEnabled,
      modelsDevCachedAt: modelsDevCache?.fetchedAt ?? null,
      providers,
    }
  }

  // ---- Agent 工具 -----------------------------------------------------------

  const labelOf = (field) => FIELD_LABELS[field] ?? field
  const quote = (items) => items.map((id) => `「${id}」`).join('、')
  const formatFilled = (filled) => filled
    .map((item) => `「${item.id}」${item.fields.map((field) => `${labelOf(field)}←${SOURCE_LABELS[item.from[field]] ?? item.from[field]}`).join('、')}`)
    .join('；')
  const formatMissing = (missing) => missing
    .map((item) => `「${item.id}」${item.fields.map(labelOf).join('、')}`)
    .join('；')

  function formatResult(result) {
    const lines = [`## ${result.provider}`]
    if (result.ok === false) {
      lines.push(`失败：${result.error ?? '未知错误'}`)
      return lines.join('\n')
    }
    if (result.kind === 'probe') {
      lines.push(`在线探测完成，共测试 ${result.tested ?? 0} 个模型。`)
      if ((result.retired ?? []).length > 0) {
        lines.push(`接口提示已下线或不可用（建议从列表里移除）：${quote(result.retired)}`)
      }
      if ((result.forbidden ?? []).length > 0) {
        lines.push(`接口提示当前 Key 或套餐无权使用（建议从列表里移除）：${quote(result.forbidden)}`)
      }
      if ((result.diffs ?? []).length > 0) {
        lines.push('实测与当前配置有冲突（按当前配置去用会出错；要改就用 action=set 传对应的 params）：')
        for (const d of result.diffs) {
          lines.push(`- 「${d.id}」${labelOf(d.field)}：${d.reason}${d.suggestedParams ? `；建议 params=${JSON.stringify(d.suggestedParams)}` : ''}`)
        }
      } else if ((result.learned ?? []).length > 0) {
        lines.push('实测与当前配置没有冲突。')
      } else if (!result.blockedReason) {
        lines.push('没有得到任何实测结果。')
      }
      if ((result.notes ?? []).length > 0) {
        lines.push('仅供参考（不用改；想采用就用 action=set）：')
        for (const d of result.notes) {
          lines.push(`- 「${d.id}」${labelOf(d.field)}：${d.reason}${d.suggestedParams ? `；params=${JSON.stringify(d.suggestedParams)}` : ''}`)
        }
      }
      if (result.blockedReason) {
        lines.push(`在线探测全部被接口拒绝：${result.blockedReason}（额度用完、Key 无效或套餐不匹配时会出现）`)
      }
      const failed = result.blockedReason ? [] : (result.errors ?? []).filter((e) => e.retired !== true && e.forbidden !== true)
      if (failed.length > 0) {
        lines.push('未能测完：' + failed.map((e) => `「${e.id}」${e.error}`).join('；'))
      }
      return lines.join('\n')
    }
    if (result.kind === 'set') {
      lines.push(`已更新模型「${result.id}」的 ${(result.changed ?? []).map(labelOf).join('、') || '参数'}。`)
      return lines.join('\n')
    }
    if (result.kind === 'refresh' || result.kind === 'preview') {
      if ((result.added ?? []).length === 0 && (result.removed ?? []).length === 0) {
        lines.push('列表与接口返回的一致，没有增减。')
      } else {
        if ((result.added ?? []).length > 0) lines.push(`新增 ${result.added.length} 个：${quote(result.added)}`)
        if ((result.removed ?? []).length > 0) lines.push(`移除 ${result.removed.length} 个：${quote(result.removed)}`)
      }
      lines.push(`现在共 ${(result.after ?? []).length} 个模型。`)
      if ((result.skipped ?? []).length > 0) {
        lines.push(
          `接口列表里还有、但没有加进来的（在线实测不可用）${result.skipped.length} 个：${quote(result.skipped.map((item) => item.id))}${result.skippedNote ? `。${result.skippedNote}` : ''}`,
        )
      }
      if ((result.unusable ?? []).length > 0) {
        lines.push(`列表里有 ${result.unusable.length} 个模型在线实测不可用，可以用 action=prune 清掉：${quote(result.unusable.map((item) => item.id))}`)
      }
    }
    if (result.kind === 'prune') {
      const removed = result.removed ?? []
      if (removed.length === 0) lines.push('没有需要清理的模型。')
      else {
        lines.push(
          `已移除 ${removed.length} 个不可用模型：${removed.map((item) => `「${item.id}」（${item.reason === 'retired' ? '接口提示已下线' : '当前 Key 或套餐无权使用'}）`).join('、')}`,
        )
      }
      if ((result.kept ?? []).length > 0) lines.push(`重新实测已经可用、保留下来的：${quote(result.kept)}`)
      if ((result.unconfirmed ?? []).length > 0) {
        lines.push(`没法确认、没有移除的：${result.unconfirmed.map((item) => `「${item.id}」${item.error}`).join('；')}`)
      }
      return lines.join('\n')
    }
    const filled = result.filled ?? result.willFill ?? []
    if (filled.length > 0) lines.push(`${result.kind === 'preview' ? '刷新时会补参数' : '已补参数'}：${formatFilled(filled)}`)
    if ((result.fillFailed ?? []).length > 0) {
      lines.push(`补不了的：${result.fillFailed.map((item) => `「${item.id}」${item.error}`).join('；')}`)
    }
    if ((result.missing ?? []).length > 0) lines.push(`仍然缺、需要手动补的：${formatMissing(result.missing)}`)
    if (result.warning !== undefined) lines.push(`注意：${result.warning}`)
    if (result.kind === 'restore' && (result.restored ?? []).length > 0) lines.push(`已恢复参数：${quote(result.restored)}`)
    if (result.kind === 'fill' && filled.length === 0) lines.push('没有需要补的参数。')
    return lines.join('\n')
  }

  function formatStatus(payload) {
    const lines = ['模型参数状态：']
    for (const row of payload.providers ?? []) {
      lines.push(`## ${row.provider}`)
      lines.push(`- 接口 ${row.baseURL ?? '未配置'}；密钥${row.keyConfigured ? '已配置' : '未配置'}；${row.entries} 个模型，其中只有 id 的 ${row.bare} 个`)
      const unusable = (row.models ?? []).filter((item) => item.retired === true || item.forbidden === true)
      if (unusable.length > 0) {
        lines.push(`- 在线实测不可用，可以用 action=prune 清掉：${unusable.map((item) => `「${item.id}」`).join('、')}`)
      }
      for (const item of row.models ?? []) {
        const parts = []
        if (item.error !== undefined) parts.push(`DSH 不认这个模型：${item.error}`)
        else {
          if (item.missing.length > 0) parts.push(`需手动补：${item.missing.map(labelOf).join('、')}`)
          if (item.fillError !== undefined) parts.push(item.fillError)
          if (item.fill.length > 0) parts.push(`可自动补：${item.fill.map(labelOf).join('、')}`)
          if ((item.diffs ?? []).length > 0) parts.push(`实测不一致：${item.diffs.map((d) => `${labelOf(d.field)}`).join('、')}`)
          if (item.note !== undefined && item.fill.length === 0 && item.missing.length === 0) parts.push(item.note)
        }
        lines.push(`- 「${item.id}」${parts.length > 0 ? `（${parts.join('；')}）` : ''}`)
      }
    }
    return lines.join('\n')
  }

  function formatForModel(value) {
    if (!isObject(value)) return String(value)
    if (Array.isArray(value.results)) return value.results.map(formatResult).join('\n\n')
    if (value.kind === 'set') return formatResult(value)
    if (Array.isArray(value.providers)) return formatStatus(value)
    return value.error !== undefined ? `失败：${value.error}` : JSON.stringify(value)
  }

  // 宿主校验工具的返回值必须是「无损 JSON」：任何地方出现 undefined（对象的值或数组的元素）、
  // 非有限数或 -0，整份结果都会被拒收。返回前先清理：值是 undefined 的键丢掉，数组里的 undefined 变成 null。
  function toLossless(value) {
    if (value === null) return null
    if (typeof value === 'boolean' || typeof value === 'string') return value
    if (typeof value === 'number') return Number.isFinite(value) && !Object.is(value, -0) ? value : null
    if (Array.isArray(value)) return Array.from(value, (item) => toLossless(item) ?? null)
    if (typeof value === 'object') {
      const out = {}
      for (const key of Object.keys(value)) {
        const item = toLossless(value[key])
        if (item !== undefined) out[key] = item
      }
      return out
    }
    return undefined
  }

  let toolRegistered = false
  function registerTool() {
    if (toolRegistered) return
    const tools = services().tools
    if (tools === undefined || typeof tools.register !== 'function') return
    try {
      tools.register({
        name: 'model_list_refresh',
        description:
          '管理 DSH 的模型列表和模型参数，八个动作：'
          + 'action=preview：只拉取接口、报告新增/移除与将补参数，不写配置。'
          + 'action=refresh：重新拉取模型列表，整体替换配置里的 models，并从多来源+在线探测自动补齐参数。'
          + 'action=status：只读不联网。报告每个模型的参数来源、仍需手动补的字段、以及实测与配置的差异。'
          + 'action=fill：不改列表成员，按多来源（参数快照、接口元数据、规格表、DSH 内置目录、models.dev、其他厂商目录、在线探测）尽量补齐缺失参数，补不上的会明确列出。'
          + 'action=probe：显式对 provider 全部模型做在线探测（最大输出上限、思考档位枚举、双色纯色图多模态认图），对比并报告与当前配置不一致之处。'
          + 'action=set：手动补或修改单个模型的参数（需传 provider、model、params），校验并让 DSH 核对，失败自动回滚。'
          + 'action=restore：用参数快照给模型补回参数，不改列表成员。'
          + 'action=prune：把在线实测已下线 / 当前 Key 无权使用的模型从配置里移除（移除前逐个重新实测确认，接口整体被拒时不移除）。',
        parameters: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: ['refresh', 'preview', 'status', 'fill', 'probe', 'set', 'restore', 'prune'],
              description: 'refresh（默认）、preview、status、fill、probe、set、restore 或 prune。',
            },
            provider: {
              type: 'string',
              description: '只处理一家，填 provider 名（如 minimax-cn）；restore / set 必填。缺省处理全部已配置的 provider。',
            },
            model: {
              type: 'string',
              description: 'action=set 时必填：要修改参数的模型 id。',
            },
            params: {
              type: 'object',
              description: 'action=set 时必填：要写入或覆盖的字段（name / contextWindow / maxTokens / input / reasoningEfforts / compat；某键传 null 表示移除该键）。',
              additionalProperties: true,
            },
          },
          additionalProperties: false,
        },
        output: {
          schema: { type: 'object', additionalProperties: true },
          render: (args, value) => [{ type: 'text', text: formatForModel(value) }],
        },
        timeoutMs: 180_000,
        isConcurrencySafe: () => false,
        execute: async (args) => {
          const only = isObject(args) && typeof args.provider === 'string' && args.provider.length > 0
            ? [args.provider]
            : null
          const action = isObject(args) && typeof args.action === 'string' ? args.action : 'refresh'
          let value
          if (action === 'set') {
            if (only === null || typeof args?.model !== 'string' || !isObject(args?.params)) {
              throw new Error('set 需要同时提供 provider、model 和 params')
            }
            value = await setModel(only[0], args.model, args.params)
          } else if (action === 'restore') {
            if (only === null) throw new Error('restore 需要用 provider 指定一家')
            value = await restore(only)
          } else if (action === 'refresh') {
            value = await refresh(only)
          } else if (action === 'preview') {
            value = await preview(only)
          } else if (action === 'status') {
            value = await statusPayload()
          } else if (action === 'fill') {
            value = await fill(only)
          } else if (action === 'probe') {
            value = await probe(only)
          } else if (action === 'prune') {
            value = await prune(only)
          } else {
            throw new Error(`不认识的 action「${action}」：只支持 refresh、preview、status、fill、probe、set、restore、prune`)
          }
          return toLossless(value)
        },
      })
      toolRegistered = true
    } catch {
      /* 工具注册失败不该拖垮插件 */
    }
  }

  // ---- HTTP 路由 ------------------------------------------------------------

  const handleStatus = (req, res) => {
    registerTool()
    void statusPayload()
      .then((payload) => sendJson(res, payload))
      .catch((cause) => sendJson(res, { ok: false, error: message(cause) }, 500))
  }

  const handlePost = (kind) => (req, res) => {
    registerTool()
    if (req.method !== 'POST') {
      sendJson(res, { ok: false, error: '只支持 POST' }, 405)
      return
    }
    void (async () => {
      const body = await readBody(req)
      if (kind === 'set') {
        const provider = isObject(body) && typeof body.provider === 'string' ? body.provider : ''
        const id = isObject(body) && typeof body.id === 'string' ? body.id : ''
        const params = isObject(body) && isObject(body.params) ? body.params : null
        if (provider.length === 0 || id.length === 0 || params === null) {
          throw new Error('缺少 provider、id 或 params')
        }
        return await setModel(provider, id, params)
      }
      if (kind === 'restore') {
        const provider = isObject(body) && typeof body.provider === 'string' ? body.provider : ''
        if (provider.length === 0) throw new Error('缺少 provider')
        return await restore([provider])
      }
      const only = isObject(body) && Array.isArray(body.providers) ? body.providers : null
      if (kind === 'preview') return await preview(only)
      if (kind === 'fill') return await fill(only)
      if (kind === 'probe') return await probe(only)
      if (kind === 'prune') return await prune(only)
      return await refresh(only)
    })()
      .then((payload) => sendJson(res, payload, payload?.ok === false && kind === 'set' ? 400 : 200))
      .catch((cause) => sendJson(res, { ok: false, error: message(cause) }, 500))
  }

  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: `${BASE}/status.json`, handler: handleStatus }), 'dsh-model-refresh: status')
  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: `${BASE}/refresh.json`, handler: handlePost('refresh') }), 'dsh-model-refresh: refresh')
  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: `${BASE}/preview.json`, handler: handlePost('preview') }), 'dsh-model-refresh: preview')
  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: `${BASE}/fill.json`, handler: handlePost('fill') }), 'dsh-model-refresh: fill')
  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: `${BASE}/probe.json`, handler: handlePost('probe') }), 'dsh-model-refresh: probe')
  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: `${BASE}/set.json`, handler: handlePost('set') }), 'dsh-model-refresh: set')
  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: `${BASE}/restore.json`, handler: handlePost('restore') }), 'dsh-model-refresh: restore')
  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: `${BASE}/prune.json`, handler: handlePost('prune') }), 'dsh-model-refresh: prune')

  registerTool()
}
