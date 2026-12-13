/**
 * dsh-model-refresh — 多来源参数解析与索引模块。
 *
 * 负责除参数快照和在线探测外的全部静态/元数据来源：
 *   1. endpoint       provider 自己 /models 接口返回的原始字段（如 Kimi）；缓存在 endpoint-meta.json
 *   2. spec           官方规格表（SPECS），记录已按官方文档与接口实测核对的准确值
 *   3. catalog        DSH 内置目录文件（本家 provider.json）
 *   4. dev            https://models.dev/api.json（免费免 Key，24h 缓存在 modelsdev.json）
 *   5. catalog-other  DSH 内置目录里其他厂商的同名模型（按规范化 id 匹配取众数）
 *   6. sibling compat 本家目录里同协议其他模型的 compat 众数（自动剔除 DSH 不收的字段）
 */

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { effortsListToMap } from './probe.js'

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)

// ---------- 基础常量 ----------

export const FIELDS = ['name', 'contextWindow', 'maxTokens', 'input', 'reasoningEfforts']
export const FIELD_LABELS = {
  name: '名称',
  contextWindow: '上下文窗口',
  maxTokens: '最大输出',
  input: '输入模态',
  reasoningEfforts: '思考档位',
}
export const LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
export const BASE_LEVELS = ['minimal', 'low', 'medium', 'high']
export const MODALITIES = ['text', 'image']
/** 没有任何来源时 DSH 的运行值（dsh-llm-pi-ai 的 DEFAULT_*）。 */
export const DEFAULTS = { contextWindow: 1_000_000, maxTokens: 128_000, input: ['text'] }

/** DSH 允许写进 compat 的字段，按协议分（与 dsh-llm-pi-ai 的 COMPAT_*_GATE 一致）。 */
export const COMPAT_OFFERED = {
  'openai-completions': [
    'supportsStore', 'supportsDeveloperRole', 'supportsReasoningEffort', 'supportsUsageInStreaming', 'supportsFinishReason',
    'maxTokensField', 'requiresToolResultName', 'requiresAssistantAfterToolResult', 'requiresThinkingAsText',
    'requiresReasoningContentOnAssistantMessages', 'thinkingFormat', 'chatTemplateKwargs', 'chatTemplateArgs',
    'supportsThinkingTokenBudget', 'thinkingTokenBudgetField', 'vllmPriority', 'supportsStrictMode', 'cacheControlFormat',
    'supportsLongCacheRetention',
  ],
  'openai-responses': ['supportsDeveloperRole', 'supportsMaxOutputTokens', 'supportsStrictMode', 'supportsLongCacheRetention'],
  'azure-openai-responses': ['supportsDeveloperRole', 'supportsMaxOutputTokens', 'supportsStrictMode', 'supportsLongCacheRetention'],
  'openai-codex-responses': ['supportsDeveloperRole', 'supportsMaxOutputTokens', 'supportsStrictMode', 'supportsLongCacheRetention'],
  'anthropic-messages': [
    'supportsEagerToolInputStreaming', 'supportsLongCacheRetention', 'supportsCacheControlOnTools', 'supportsTemperature',
    'forceAdaptiveThinking', 'allowEmptySignature', 'supportsStrictTools',
  ],
  'bedrock-converse-stream': ['supportsStrictMode'],
}
export const COMPAT_ANY = new Set(Object.values(COMPAT_OFFERED).flat())

/** 协议在没有档位映射时，各档位实际发往接口的值（piai 源码核对）。 */
export const IDENTITY_WIRE = {
  'openai-completions': Object.fromEntries(BASE_LEVELS.map((level) => [level, level])),
  'anthropic-messages': { minimal: 'low', low: 'low', medium: 'medium', high: 'high' },
}
/** 这些格式下没映射的档位什么也不发，照写档位名会改变运行效果。 */
export const UNPINNABLE_FORMATS = ['ant-ling']

export const SOURCE_LABELS = {
  config: '已配置',
  snapshot: '参数快照',
  endpoint: '接口元数据',
  spec: '规格表',
  catalog: '内置目录',
  dev: 'models.dev',
  'catalog-other': '其他厂商目录',
  probe: '在线实测',
  sibling: '同家目录',
  default: '默认值',
  none: '不用写',
}

// ---------- 官方规格表（SPECS） ----------

const ZAI = { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: false, maxTokensField: 'max_tokens', thinkingFormat: 'zai' }
const ZAI_EFFORT = { ...ZAI, supportsReasoningEffort: true }
const ZAI_LEVELS = { off: 'off', minimal: 'minimal', low: 'low', medium: 'medium', high: 'high' }
const MIMO = { supportsStrictMode: true, supportsReasoningEffort: false, requiresReasoningContentOnAssistantMessages: true, thinkingFormat: 'deepseek' }
const MIMO_LEVELS = { off: 'off', high: 'high' }
const ADAPTIVE = { 'anthropic-messages': { forceAdaptiveThinking: true } }
const M2 = { contextWindow: 204800, maxTokens: 131072, input: ['text'], reasoningEfforts: { minimal: 'minimal', low: 'low', medium: 'medium', high: 'high' } }
const glm = (name, levels, compat, extra) => ({ name, contextWindow: 204800, maxTokens: 131072, input: ['text'], reasoningEfforts: levels, compat: { 'openai-completions': compat }, ...extra })
const mimo = (name) => ({ name, contextWindow: 1048576, maxTokens: 131072, input: ['text', 'image'], reasoningEfforts: MIMO_LEVELS, compat: { 'openai-completions': MIMO } })

export const SPECS = {
  checkedAt: '2026-12-13',
  providers: {
    'zai-coding-cn': {
      api: 'openai-completions',
      format: 'zai',
      models: {
        'glm-4.5': glm('GLM-4.5', ZAI_LEVELS, ZAI, { contextWindow: 131072, maxTokens: 98304 }),
        'glm-4.5-air': glm('GLM-4.5-Air', ZAI_LEVELS, ZAI, { contextWindow: 131072, maxTokens: 98304 }),
        'glm-4.6': glm('GLM-4.6', ZAI_LEVELS, ZAI),
        'glm-4.7': glm('GLM-4.7', ZAI_LEVELS, ZAI),
        'glm-5': glm('GLM-5', ZAI_LEVELS, ZAI),
        'glm-5-turbo': glm('GLM-5-Turbo', ZAI_LEVELS, ZAI),
        'glm-5.1': glm('GLM-5.1', ZAI_LEVELS, ZAI),
        'glm-5.2': glm('GLM-5.2', { off: 'off', high: 'high', max: 'max' }, ZAI_EFFORT, { contextWindow: 1048576 }),
        'glm-5.3': glm('GLM-5.3', { low: 'low', high: 'high', max: 'max' }, ZAI_EFFORT, { contextWindow: 1048576 }),
        'glm-5.3-flash': glm('GLM-5.3-Flash', { low: 'low', high: 'high', max: 'max' }, ZAI_EFFORT, { contextWindow: 1048576, input: ['text', 'image'] }),
        'glm-5.3-flashx': glm('GLM-5.3-FlashX', { low: 'low', high: 'high', max: 'max' }, ZAI_EFFORT, { contextWindow: 1048576, input: ['text', 'image'] }),
        'glm-5.3-flashx-legal': glm('GLM-5.3-FlashX-Legal', { low: 'low', high: 'high', max: 'max' }, ZAI_EFFORT, { contextWindow: 1048576, input: ['text', 'image'] }),
        'glm-5.4': glm('GLM-5.4', { low: 'low', high: 'high', max: 'max' }, ZAI_EFFORT, { contextWindow: 1048576, input: ['text', 'image'] }),
      },
    },
    'kimi-coding': { api: 'openai-completions', format: 'openai', models: {} },
    'minimax-cn': {
      api: 'anthropic-messages',
      models: {
        // 实测 + models.dev：MiniMax-M4 输出上限 262144，M3.1-Flash 524288
        'MiniMax-M4': { name: 'MiniMax M4', contextWindow: 1000000, maxTokens: 262144, input: ['text', 'image'], reasoningEfforts: { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' }, compat: ADAPTIVE },
        'MiniMax-M3.1-Flash': { name: 'MiniMax-M3.1-Flash', contextWindow: 1000000, maxTokens: 524288, input: ['text', 'image'], reasoningEfforts: { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' }, compat: ADAPTIVE },
        'MiniMax-M3': { name: 'MiniMax-M3', contextWindow: 1000000, maxTokens: 512000, input: ['text', 'image'] },
        'MiniMax-M2.7': { ...M2, name: 'MiniMax-M2.7' },
        'MiniMax-M2.7-highspeed': { ...M2, name: 'MiniMax-M2.7-highspeed' },
        'MiniMax-M2.5': { ...M2, name: 'MiniMax-M2.5' },
        'MiniMax-M2.5-highspeed': { ...M2, name: 'MiniMax-M2.5-highspeed' },
        'MiniMax-M2.1': { ...M2, name: 'MiniMax-M2.1' },
        'MiniMax-M2.1-highspeed': { ...M2, name: 'MiniMax-M2.1-highspeed' },
        'MiniMax-M2': { ...M2, name: 'MiniMax-M2' },
      },
    },
    'xiaomi-token-plan-cn': {
      api: 'openai-completions',
      format: 'deepseek',
      models: {
        'mimo-v2.6-flash': mimo('MiMo-V2.6-Flash'),
        'mimo-v2.6-pro': mimo('MiMo-V2.6-Pro'),
        'mimo-v2.6-pro-ultraspeed': mimo('MiMo-V2.6-Pro-UltraSpeed'),
      },
    },
  },
}

// ---------- 小工具 ----------

export function normId(id) {
  return String(id ?? '').trim().replace(/^[^/]+\//, '').toLowerCase()
}

export function compatOf(raw, api) {
  if (!isObject(raw?.compat)) return undefined
  return isObject(raw.compat[api]) ? raw.compat[api] : raw.compat
}

export function filterCompatForApi(rawCompat, api) {
  if (!isObject(rawCompat)) return undefined
  const offered = COMPAT_OFFERED[api]
  if (offered === undefined) return undefined
  const out = {}
  for (const [k, v] of Object.entries(rawCompat)) {
    if (!offered.includes(k)) continue
    if (v === null || v === undefined) continue
    if (/^(supports|requires|force|allow)/.test(k) && typeof v !== 'boolean') continue
    out[k] = v
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function stableJson(obj) {
  if (!isObject(obj)) return JSON.stringify(obj)
  const sorted = {}
  for (const k of Object.keys(obj).sort()) sorted[k] = obj[k]
  return JSON.stringify(sorted)
}

function modeOf(items, keyFn = (x) => JSON.stringify(x)) {
  if (!Array.isArray(items) || items.length === 0) return undefined
  const counts = new Map()
  const samples = new Map()
  for (const item of items) {
    if (item === undefined || item === null) continue
    const k = keyFn(item)
    counts.set(k, (counts.get(k) ?? 0) + 1)
    if (!samples.has(k)) samples.set(k, item)
  }
  let bestKey = null
  let bestCount = 0
  for (const [k, count] of counts) {
    if (count > bestCount) {
      bestKey = k
      bestCount = count
    }
  }
  return bestKey === null ? undefined : { value: samples.get(bestKey), count: bestCount }
}

function cleanInputModalities(list) {
  if (!Array.isArray(list)) return undefined
  const filtered = MODALITIES.filter((m) => list.includes(m))
  if (filtered.length === 0) return undefined
  if (!filtered.includes('text')) filtered.unshift('text')
  return filtered
}

const posInt = (v) => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 1 ? v : undefined)

// ---------- DSH 内置目录文件（本家 + 全库索引 + 同家 compat） ----------

const CATALOG_REL = join('node_modules', '@earendil-works', 'pi-ai', 'dist', 'providers', 'data')
const catalogCacheByRoot = new Map()

export function catalogRoots() {
  const roots = new Set()
  if (typeof process.env.DSH_MODEL_REFRESH_CATALOG_ROOT === 'string' && process.env.DSH_MODEL_REFRESH_CATALOG_ROOT.length > 0) {
    roots.add(process.env.DSH_MODEL_REFRESH_CATALOG_ROOT)
  }
  for (const item of [process.execPath, ...process.argv]) {
    if (typeof item !== 'string' || item.length === 0) continue
    const at = item.indexOf('.asar')
    if (at !== -1) roots.add(item.slice(0, at + 5))
  }
  if (typeof process.execPath === 'string' && process.execPath.length > 0) {
    roots.add(join(dirname(process.execPath), '..', 'Resources', 'app.asar'))
  }
  return [...roots]
}

function parseCatalogJson(parsed) {
  const models = new Map()
  for (const group of Object.values(isObject(parsed) ? parsed : {})) {
    if (!isObject(group)) continue
    for (const [key, model] of Object.entries(group)) {
      if (!isObject(model)) continue
      const id = typeof model.id === 'string' ? model.id : key.replace(/^.*:/, '')
      if (!models.has(id)) models.set(id, [])
      models.get(id).push({ ...model, id })
    }
  }
  return models
}

function getRootState() {
  const rootKey = process.env.DSH_MODEL_REFRESH_CATALOG_ROOT ?? '__default__'
  if (!catalogCacheByRoot.has(rootKey)) {
    catalogCacheByRoot.set(rootKey, { files: new Map(), allLoaded: false, allByNorm: new Map() })
  }
  return catalogCacheByRoot.get(rootKey)
}

/** 读取本家 provider 的 DSH 内置目录文件（id → 原始条目列表）。 */
export function catalogFileOf(provider) {
  const state = getRootState()
  if (state.files.has(provider)) return state.files.get(provider)
  let found = null
  for (const root of catalogRoots()) {
    try {
      const parsed = JSON.parse(readFileSync(join(root, CATALOG_REL, `${provider}.json`), 'utf8'))
      found = parseCatalogJson(parsed)
      break
    } catch {
      /* 换下一个候选路径 */
    }
  }
  state.files.set(provider, found)
  return found
}

/** 本家 provider 在 DSH 内置目录里的协议与默认地址：data 文件只有一个协议分组时取它作 api；baseUrl 从 providers/<id>.js 模块源码里取。 */
export function catalogProviderMeta(provider) {
  const state = getRootState()
  if (state.meta === undefined) state.meta = new Map()
  if (state.meta.has(provider)) return state.meta.get(provider)
  const meta = {}
  try {
    const raw = JSON.parse(readFileSync(join(catalogRoots()[0], CATALOG_REL, `${provider}.json`), 'utf8'))
    const groups = Object.keys(isObject(raw) ? raw : {}).filter((key) => isObject(raw[key]))
    if (groups.length === 1) meta.api = groups[0]
  } catch {
    /* 没有目录文件 */
  }
  for (const root of catalogRoots()) {
    try {
      const src = readFileSync(join(root, CATALOG_REL, '..', `${provider}.js`), 'utf8')
      const hit = /baseUrl:\s*"([^"]+)"/.exec(src)
      if (hit !== null && !hit[1].includes('{')) meta.baseUrl = hit[1]
      break
    } catch {
      /* 换下一个候选路径 */
    }
  }
  state.meta.set(provider, meta)
  return meta
}

/** 扫描 DSH 内置目录的全部 provider 文件，建规范化 id 索引供 catalog-other 查同名模型。 */
function ensureAllCatalogsIndexed() {
  const state = getRootState()
  if (state.allLoaded) return state.allByNorm
  state.allLoaded = true
  for (const root of catalogRoots()) {
    const dir = join(root, CATALOG_REL)
    let entries
    try {
      entries = readdirSync(dir)
    } catch {
      continue
    }
    for (const file of entries) {
      if (!file.endsWith('.json')) continue
      const prov = file.slice(0, -5)
      let models = state.files.get(prov)
      if (models === undefined) {
        try {
          const parsed = JSON.parse(readFileSync(join(dir, file), 'utf8'))
          models = parseCatalogJson(parsed)
          state.files.set(prov, models)
        } catch {
          continue
        }
      }
      if (models === null) continue
      for (const [id, list] of models) {
        const nk = normId(id)
        if (!state.allByNorm.has(nk)) state.allByNorm.set(nk, [])
        for (const item of list) state.allByNorm.get(nk).push({ ...item, __provider: prov })
      }
    }
    if (state.allByNorm.size > 0) break
  }
  return state.allByNorm
}

/** 从其他厂商的内置目录文件里查同名模型（按字段取众数）。 */
export function lookupOtherCatalog(ownProvider, modelId) {
  const index = ensureAllCatalogsIndexed()
  const rawList = index.get(normId(modelId))
  if (!Array.isArray(rawList) || rawList.length === 0) return null
  const candidates = rawList.filter((item) => item.__provider !== ownProvider)
  if (candidates.length === 0) return null

  const providers = [...new Set(candidates.map((c) => c.__provider))]
  const names = candidates.map((c) => (typeof c.name === 'string' && c.name.trim() !== '' && c.name.trim() !== modelId ? c.name.trim() : null)).filter(Boolean)
  const ctxs = candidates.map((c) => posInt(c.contextWindow)).filter(Boolean)
  const outs = candidates
    .map((c) => {
      const o = posInt(c.maxTokens)
      const cx = posInt(c.contextWindow)
      return o !== undefined && (cx === undefined || o < cx) ? o : undefined
    })
    .filter(Boolean)
  const inputs = candidates.map((c) => cleanInputModalities(c.input)).filter(Boolean)

  // 从其他目录的 thinkingLevelMap 提取明确档位
  const effortMaps = []
  for (const c of candidates) {
    if (c.reasoning === false) {
      effortMaps.push(false)
    } else if (isObject(c.thinkingLevelMap)) {
      const map = {}
      let active = 0
      for (const [k, v] of Object.entries(c.thinkingLevelMap)) {
        if (k === 'off' && v === 'off') map.off = 'off'
        else if (typeof v === 'string' && v.trim() !== '' && LEVELS.includes(k)) {
          map[k] = v.trim()
          if (k !== 'off') active += 1
        }
      }
      if (active > 0) effortMaps.push(map)
    }
  }

  const out = {
    providers,
    name: modeOf(names)?.value,
    contextWindow: modeOf(ctxs)?.value,
    maxTokens: modeOf(outs)?.value,
    input: modeOf(inputs)?.value,
    reasoningEfforts: modeOf(effortMaps, stableJson)?.value,
  }
  if (out.name === undefined && out.contextWindow === undefined && out.maxTokens === undefined
    && out.input === undefined && out.reasoningEfforts === undefined) {
    return null
  }
  return out
}

/**
 * 从同家 provider 的内置目录里推断新模型的 compat：
 * 过滤掉 DSH 不收的字段，按是否多档位思考（supportsReasoningEffort）分组取一致值或众数。
 */
export function inferSiblingCompat(provider, api, wantsMultiEffort) {
  const map = catalogFileOf(provider)
  if (map === null || map === undefined) return undefined
  const cleaned = []
  for (const list of map.values()) {
    for (const item of list) {
      if (item.api !== api) continue
      const c = filterCompatForApi(compatOf(item, api), api)
      if (c !== undefined) cleaned.push(c)
    }
  }
  if (cleaned.length === 0) return undefined
  const uniqueAll = new Set(cleaned.map(stableJson))
  if (uniqueAll.size === 1) return cleaned[0]
  if (typeof wantsMultiEffort === 'boolean') {
    const matched = cleaned.filter((c) => Boolean(c.supportsReasoningEffort) === wantsMultiEffort)
    if (matched.length > 0) {
      const m = modeOf(matched, stableJson)
      if (m !== undefined && (matched.length === m.count || m.count >= 2)) return m.value
    }
  }
  const overall = modeOf(cleaned, stableJson)
  if (overall !== undefined && overall.count >= 2 && overall.count / cleaned.length >= 0.6) return overall.value
  return undefined
}

// ---------- Endpoint /models 原始元数据抓取与缓存 ----------

export function endpointMetaPath(homeDir) {
  return join(homeDir, 'dsh-model-refresh', 'endpoint-meta.json')
}

export function loadEndpointMetaCache(homeDir) {
  try {
    const parsed = JSON.parse(readFileSync(endpointMetaPath(homeDir), 'utf8'))
    return isObject(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

export function saveEndpointMetaCache(homeDir, cache) {
  try {
    const path = endpointMetaPath(homeDir)
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, JSON.stringify(cache, null, 2) + '\n', { mode: 0o600 })
  } catch {
    /* 缓存写不进去不阻断主流程 */
  }
}

export function modelsListUrl(baseURL, api) {
  const base = String(baseURL ?? '').replace(/\/+$/, '')
  if (base.length === 0) return null
  if (api === 'anthropic-messages') {
    const root = base.replace(/\/v1$/i, '')
    return `${root}/v1/models?limit=1000`
  }
  return `${base}/models`
}

/** 从 /models 单条原始 JSON 里抽取有效参数；完全没给参数返回 null。 */
export function parseEndpointModel(raw) {
  if (!isObject(raw) || typeof raw.id !== 'string' || raw.id.length === 0) return null
  const out = {}
  const nameCand = typeof raw.display_name === 'string' && raw.display_name.trim() !== ''
    ? raw.display_name.trim()
    : typeof raw.name === 'string' && raw.name.trim() !== ''
      ? raw.name.trim()
      : undefined
  if (nameCand !== undefined && nameCand !== raw.id) out.name = nameCand

  const ctx = posInt(raw.context_length)
    ?? posInt(raw.limit?.context)
    ?? posInt(raw.context_window)
    ?? posInt(raw.max_context_length)
    ?? posInt(raw.max_model_len)
  if (ctx !== undefined) out.contextWindow = ctx

  const maxOut = posInt(raw.limit?.output)
    ?? posInt(raw.max_output_tokens)
    ?? posInt(raw.max_completion_tokens)
    ?? posInt(raw.max_tokens)
  if (maxOut !== undefined && (ctx === undefined || maxOut < ctx)) out.maxTokens = maxOut

  let input
  if (Array.isArray(raw.modalities?.input)) {
    input = cleanInputModalities(raw.modalities.input)
  } else if (Array.isArray(raw.architecture?.input_modalities)) {
    input = cleanInputModalities(raw.architecture.input_modalities)
  } else if (typeof raw.supports_image_in === 'boolean') {
    input = raw.supports_image_in ? ['text', 'image'] : ['text']
  } else if (typeof raw.vision === 'boolean') {
    input = raw.vision ? ['text', 'image'] : ['text']
  }
  if (input !== undefined) out.input = input

  // 思考档位：优先读取明确的合法档位列表
  const validEfforts = Array.isArray(raw.think_efforts?.valid_efforts) && raw.think_efforts.valid_efforts.length > 0
    ? raw.think_efforts.valid_efforts
    : Array.isArray(raw.reasoning?.effort?.valid) && raw.reasoning.effort.valid.length > 0
      ? raw.reasoning.effort.valid
      : Array.isArray(raw.supported_effort_levels) && raw.supported_effort_levels.length > 0
        ? raw.supported_effort_levels
        : null
  if (validEfforts !== null) {
    const mapped = effortsListToMap(validEfforts)
    if (mapped !== undefined) out.reasoningEfforts = mapped
  } else if (raw.supports_reasoning === false || raw.reasoning === false) {
    out.reasoningEfforts = false
  } else if (raw.supports_reasoning === true) {
    out.reasoningSupported = true
  }

  return Object.keys(out).length > 0 ? out : null
}

/** 拉取 provider /models 接口的原始条目并提取元数据。失败返回 null。 */
export async function fetchEndpointMeta(target, apiKey, api, opts = {}) {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') return null
  const url = modelsListUrl(target.baseURL, api)
  if (url === null) return null
  const headers = { accept: 'application/json' }
  if (isObject(target.headers)) {
    for (const [k, v] of Object.entries(target.headers)) {
      if (typeof v === 'string' && v.length > 0) headers[k] = v
    }
  }
  if (api === 'anthropic-messages') {
    headers['anthropic-version'] = headers['anthropic-version'] ?? '2023-06-01'
    if (typeof apiKey === 'string' && apiKey.length > 0) headers['x-api-key'] = apiKey
  } else if (typeof apiKey === 'string' && apiKey.length > 0) {
    headers.authorization = `Bearer ${apiKey}`
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 15_000)
  try {
    const res = await fetchImpl(url, { method: 'GET', headers, signal: controller.signal })
    if (!res.ok) return null
    const body = await res.json()
    const items = Array.isArray(body) ? body : Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : []
    const models = {}
    for (const item of items) {
      if (!isObject(item) || typeof item.id !== 'string') continue
      const parsed = parseEndpointModel(item)
      if (parsed !== null) models[item.id] = parsed
    }
    return { fetchedAt: new Date().toISOString(), api, models }
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

// ---------- models.dev 抓取、精简缓存与查询 ----------

const MODELS_DEV_URL = 'https://models.dev/api.json'
const MODELS_DEV_TTL_MS = 24 * 60 * 60 * 1000

const PROVIDER_DEV_ALIASES = {
  'zai-coding-cn': ['zhipuai-coding-plan', 'zhipuai', 'zai-coding-plan', 'zai'],
  'zai': ['zai', 'zai-coding-plan', 'zhipuai', 'zhipuai-coding-plan'],
  'kimi-coding': ['kimi-code-plan-cn', 'kimi-code-plan-global', 'kimi-for-coding', 'moonshotai-cn', 'moonshotai'],
  'minimax-cn': ['minimax-cn-coding-plan', 'minimax-cn', 'minimax-coding-plan', 'minimax'],
  'minimax': ['minimax-coding-plan', 'minimax', 'minimax-cn-coding-plan', 'minimax-cn'],
  'xiaomi-token-plan-cn': ['xiaomi-token-plan-cn', 'xiaomi', 'xiaomi-token-plan-sgp', 'xiaomi-token-plan-ams'],
  'deepseek': ['deepseek'],
}

export function modelsDevPath(homeDir) {
  return join(homeDir, 'dsh-model-refresh', 'modelsdev.json')
}

function slimModelsDev(raw) {
  const providers = {}
  if (!isObject(raw)) return providers
  for (const [pk, p] of Object.entries(raw)) {
    if (!isObject(p) || !isObject(p.models)) continue
    const models = {}
    for (const [mk, m] of Object.entries(p.models)) {
      if (!isObject(m)) continue
      models[mk] = {
        id: typeof m.id === 'string' ? m.id : mk,
        name: typeof m.name === 'string' ? m.name : undefined,
        limit: isObject(m.limit) ? { context: m.limit.context, output: m.limit.output } : undefined,
        modalities: isObject(m.modalities) && Array.isArray(m.modalities.input) ? { input: m.modalities.input } : undefined,
        reasoning: typeof m.reasoning === 'boolean' ? m.reasoning : undefined,
        reasoning_options: Array.isArray(m.reasoning_options) ? m.reasoning_options : undefined,
      }
    }
    providers[pk] = {
      id: pk,
      api: typeof p.api === 'string' ? p.api : undefined,
      models,
    }
  }
  return providers
}

export function readModelsDevCache(homeDir) {
  try {
    const parsed = JSON.parse(readFileSync(modelsDevPath(homeDir), 'utf8'))
    if (isObject(parsed) && isObject(parsed.providers)) return parsed
  } catch {
    /* 没缓存 */
  }
  return null
}

/** 加载 models.dev 数据；status.json 传 fetchRemote: false（绝不联网），fill/refresh/preview 传 true。 */
export async function loadModelsDev(homeDir, opts = {}) {
  const cached = readModelsDevCache(homeDir)
  const fresh = cached !== null
    && typeof cached.fetchedAt === 'string'
    && (Date.now() - Date.parse(cached.fetchedAt)) < MODELS_DEV_TTL_MS
  if (fresh || opts.fetchRemote !== true) return cached

  const fetchImpl = opts.fetchImpl ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') return cached
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 15_000)
  try {
    const res = await fetchImpl(MODELS_DEV_URL, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: controller.signal,
    })
    if (!res.ok) return cached
    const raw = await res.json()
    const slim = { fetchedAt: new Date().toISOString(), providers: slimModelsDev(raw) }
    try {
      const path = modelsDevPath(homeDir)
      mkdirSync(join(path, '..'), { recursive: true })
      writeFileSync(path, JSON.stringify(slim), { mode: 0o600 })
    } catch {
      /* 写盘失败不影响本次内存使用 */
    }
    return slim
  } catch {
    return cached
  } finally {
    clearTimeout(timer)
  }
}

function normalizeUrlParts(urlStr) {
  try {
    const u = new URL(String(urlStr))
    const path = u.pathname.replace(/\/+$/, '').replace(/\/v1$/i, '')
    return { host: u.hostname.toLowerCase(), full: `${u.hostname.toLowerCase()}${path.toLowerCase()}` }
  } catch {
    return null
  }
}

function parseModelsDevModel(m, modelId) {
  if (!isObject(m)) return null
  const out = {}
  if (typeof m.name === 'string' && m.name.trim() !== '' && m.name.trim() !== modelId) {
    out.name = m.name.trim()
  }
  const ctx = posInt(m.limit?.context)
  if (ctx !== undefined) out.contextWindow = ctx
  const maxOut = posInt(m.limit?.output)
  // 丢弃 output >= context 的明显异常值（如 models.dev 里某些条目把 output 写成了 context）
  if (maxOut !== undefined && (ctx === undefined || maxOut < ctx)) out.maxTokens = maxOut

  const input = cleanInputModalities(m.modalities?.input)
  if (input !== undefined) out.input = input

  if (m.reasoning === false) {
    out.reasoningEfforts = false
  } else if (Array.isArray(m.reasoning_options) && m.reasoning_options.length > 0) {
    const effortOpt = m.reasoning_options.find((opt) => isObject(opt) && opt.type === 'effort' && Array.isArray(opt.values) && opt.values.length > 0)
    if (effortOpt !== undefined) {
      const mapped = effortsListToMap(effortOpt.values)
      if (mapped !== undefined) out.reasoningEfforts = mapped
    } else if (m.reasoning_options.some((opt) => isObject(opt) && opt.type === 'toggle')) {
      out.reasoningEfforts = { off: 'off', high: 'high' }
      out.reasoningToggle = true
    } else if (m.reasoning === true) {
      out.reasoningSupported = true
    }
  } else if (m.reasoning === true) {
    out.reasoningSupported = true
  }
  return Object.keys(out).length > 0 ? out : null
}

/** 在 models.dev 缓存里按 provider → URL → 别名 → 跨库规范化 id 顺序查找一个模型的参数。 */
export function lookupModelsDev(cache, target, modelId) {
  if (!isObject(cache) || !isObject(cache.providers)) return null
  const providers = cache.providers
  const candidateKeys = []
  const addKey = (k) => {
    if (typeof k === 'string' && providers[k] !== undefined && !candidateKeys.includes(k)) candidateKeys.push(k)
  }

  // 1. 同名 provider
  addKey(target.provider)
  // 2. baseURL 精确匹配 api
  const targetUrl = target.baseURL ? normalizeUrlParts(target.baseURL) : null
  if (targetUrl !== null) {
    for (const [pk, p] of Object.entries(providers)) {
      const pu = p.api ? normalizeUrlParts(p.api) : null
      if (pu !== null && pu.full === targetUrl.full) addKey(pk)
    }
  }
  // 3. 预设家族别名
  for (const alias of PROVIDER_DEV_ALIASES[target.provider] ?? []) addKey(alias)
  // 4. baseURL 同 host 匹配
  if (targetUrl !== null) {
    for (const [pk, p] of Object.entries(providers)) {
      const pu = p.api ? normalizeUrlParts(p.api) : null
      if (pu !== null && pu.host === targetUrl.host) addKey(pk)
    }
  }
  // 5. provider 去后缀匹配（如 foo-coding-cn → foo）
  const stem = String(target.provider ?? '').replace(/-(?:coding|code|token|plan|cn|global|sgp|ams)+/gi, '')
  if (stem.length > 0) addKey(stem)

  const lowerId = modelId.toLowerCase()
  for (const pk of candidateKeys) {
    const models = providers[pk]?.models
    if (!isObject(models)) continue
    if (models[modelId] !== undefined) {
      const parsed = parseModelsDevModel(models[modelId], modelId)
      if (parsed !== null) return { ...parsed, devProvider: pk }
    }
    for (const [mk, m] of Object.entries(models)) {
      if (mk.toLowerCase() === lowerId) {
        const parsed = parseModelsDevModel(m, modelId)
        if (parsed !== null) return { ...parsed, devProvider: pk }
      }
    }
  }

  // 6. 跨库按规范化 id 查（例如用户自建兼容代理 / 新厂商）
  const nk = normId(modelId)
  const crossHits = []
  for (const [pk, p] of Object.entries(providers)) {
    for (const [mk, m] of Object.entries(p.models ?? {})) {
      if (normId(mk) === nk) {
        const parsed = parseModelsDevModel(m, modelId)
        if (parsed !== null) crossHits.push({ ...parsed, devProvider: pk })
      }
    }
  }
  if (crossHits.length === 0) return null
  const out = {
    devProvider: crossHits[0].devProvider,
    crossProvider: true,
    name: modeOf(crossHits.map((h) => h.name).filter(Boolean))?.value,
    contextWindow: modeOf(crossHits.map((h) => h.contextWindow).filter(Boolean))?.value,
    maxTokens: modeOf(crossHits.map((h) => h.maxTokens).filter(Boolean))?.value,
    input: modeOf(crossHits.map((h) => h.input).filter(Boolean))?.value,
    reasoningEfforts: modeOf(crossHits.map((h) => h.reasoningEfforts).filter((x) => x !== undefined), stableJson)?.value,
  }
  if (out.name === undefined && out.contextWindow === undefined && out.maxTokens === undefined
    && out.input === undefined && out.reasoningEfforts === undefined) {
    return null
  }
  return out
}

export { MODELS_DEV_TTL_MS, MODELS_DEV_URL }
