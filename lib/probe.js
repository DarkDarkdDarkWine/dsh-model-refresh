/**
 * dsh-model-refresh — 在线探测模块。
 *
 * 对没有完整静态参数的模型（或用户显式点击「在线探测」时），用很小的请求
 * 向 provider 自己的对话接口做三项实测：
 *   1. cap     发超大 max_tokens，从 400 报错里提取接口实际允许的输出上限；
 *   2. efforts 发无效档位 "__probe__"，从 400 报错的枚举里提取合法思考档位；
 *              返回 200 时顺带观察响应里是否出现思考输出（绝不因未见到思考而判为不思考）；
 *   3. vision  发 128×128 纯色 PNG 问背景色；答对后换第二种颜色复测，两次都对才算支持图片，
 *              防止像某些文本模型那样静默忽略图片并瞎猜颜色。
 *
 * 探测结果缓存在 <DSH_HOME>/dsh-model-refresh/probes.json（30 天有效）。
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'

const PROBE_TTL_MS = 30 * 24 * 60 * 60 * 1000
const DEFAULT_REQ_TIMEOUT_MS = 25_000
const DEFAULT_PROVIDER_BUDGET_MS = 120_000
const PROBE_MAX_TOKENS_TEST = 99_999_999

const VALID_EFFORT_WORDS = ['none', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
// 顺序即提问顺序。实测（2026-12-13，MiniMax M4 / M3 / M3.1-Flash）：蓝、红 20/20 答对，
// 纯绿常被答成 black / blue，所以不放在前两位；橙只在需要第三次时用。
const COLOR_POOL = [
  { name: 'blue', rgb: [0, 0, 255], words: ['blue', 'azure', 'navy', 'cobalt', 'sapphire'] },
  { name: 'red', rgb: [255, 0, 0], words: ['red', 'crimson', 'scarlet'] },
  { name: 'orange', rgb: [255, 140, 0], words: ['orange', 'amber', 'tangerine'] },
]

const VISION_PROMPT = 'What is the background color of this image? Answer with one lowercase English word.'

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)

// ---------- 纯色 PNG 生成（只用 Node 内置 zlib） ----------

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i]
    for (let k = 0; k < 8; k += 1) c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
  }
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const tag = Buffer.from(type, 'ascii')
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0)
  return Buffer.concat([len, tag, data, crcBuf])
}

const pngCache = new Map()

/** 生成指定 RGB 纯色 PNG 的 base64 字符串（默认 128×128，避免被视觉编码器缩放丢失）。 */
export function solidPngBase64(r, g, b, width = 128, height = 128) {
  const key = `${r},${g},${b},${width}x${height}`
  if (pngCache.has(key)) return pngCache.get(key)
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // RGB
  const row = Buffer.alloc(1 + width * 3)
  row[0] = 0 // filter: None
  for (let x = 0; x < width; x += 1) {
    row[1 + x * 3] = r
    row[2 + x * 3] = g
    row[3 + x * 3] = b
  }
  const raw = Buffer.concat(Array.from({ length: height }, () => row))
  const bytes = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
  const encoded = bytes.toString('base64')
  pngCache.set(key, encoded)
  return encoded
}

// ---------- 错误与响应解析 ----------

/** 去掉类似 MiniMax 末尾 ` (2013)` 这种错误码，以免误当成 token 数。 */
function stripTrailingErrorCode(text) {
  return String(text ?? '').replace(/\s*\(\d{3,5}\)\s*$/g, '')
}

/** 从 400 错误信息里解析接口允许的最大输出 token 数。 */
export function parseMaxTokensCap(errorText) {
  const clean = stripTrailingErrorCode(errorText)
  if (clean.length === 0) return null
  const patterns = [
    // 区间写法：[1,131072] / [1, 393216] / (0, 65536]
    /[\[(]\s*\d+\s*[,~-]\s*(\d{4,7})\s*[\])]/gi,
    // between 1 and 131072 / from 1 to 65536
    /(?:between|from)\s+\d+\s+(?:and|to)\s+(\d{4,7})/gi,
    // does not support max tokens > 262144 / max_tokens must be <= 65536
    /(?:max[_ ]?(?:completion_|output_)?tokens?|output)\b[^.\n]{0,40}?(?:>|>=|<=|<|exceeds?|limit|maximum|at most|up to|is)\D{0,15}(\d{4,7})/gi,
    // 中文：最大输出 / 限制数值范围 / 不能超过 131072
    /(?:最大|上限|不超过|超过|限制)[^.\n]{0,20}?(\d{4,7})/gi,
  ]
  const found = []
  for (const re of patterns) {
    let match
    while ((match = re.exec(clean)) !== null) {
      const value = Number.parseInt(match[1], 10)
      if (Number.isSafeInteger(value) && value >= 1024 && value < PROBE_MAX_TOKENS_TEST) {
        found.push(value)
      }
    }
  }
  if (found.length === 0) return null
  return Math.max(...found)
}

/** 从 400 错误信息里解析接口支持的思考档位枚举（如 allowed: low, medium, high, xhigh, max）。 */
export function parseAllowedEfforts(errorText) {
  const text = String(errorText ?? '')
  if (text.length === 0) return null
  // 必须先命中明确的「档位枚举」语境，防止把普通报错句里的词误当档位
  const contextPatterns = [
    /(?:allowed|supported|valid|expected|available|one of|must be|enum|options?|choices?|取值范围|可选(?:值)?)\s*[:：=]?\s*[\[(\{'"]?([^.\n;!?]{2,140})/gi,
  ]
  const matches = []
  for (const re of contextPatterns) {
    let match
    while ((match = re.exec(text)) !== null) {
      const segment = match[1]
      const tokens = segment.toLowerCase().match(/\b[a-z]+\b/g) ?? []
      const levels = []
      for (const word of tokens) {
        if (VALID_EFFORT_WORDS.includes(word) && !levels.includes(word)) levels.push(word)
      }
      if (levels.length >= 2) matches.push(levels)
    }
  }
  if (matches.length === 0) return null
  // 取最长的合法列表
  matches.sort((a, b) => b.length - a.length)
  return matches[0]
}

/** 把原始档位字符串数组转换为 DSH 的 reasoningEfforts 映射对象。 */
export function effortsListToMap(levels) {
  if (!Array.isArray(levels) || levels.length === 0) return undefined
  const map = {}
  let active = 0
  for (const raw of levels) {
    const word = String(raw).toLowerCase().trim()
    if (word === 'none') {
      // 接口把 none 列为合法值：关思考时就发 reasoning_effort: "none"（写成 null 等于什么都不发）
      if (map.off === undefined) map.off = 'none'
    } else if (word === 'off') {
      map.off = 'off'
    } else if (['minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(word)) {
      map[word] = word
      active += 1
    }
  }
  return active > 0 ? map : undefined
}

/** 从接口响应里提取正文文本和是否观察到思考输出。 */
export function inspectChatResponse(json, api) {
  if (!isObject(json)) return { text: '', thinking: false }
  if (api === 'anthropic-messages' || Array.isArray(json.content)) {
    const blocks = Array.isArray(json.content) ? json.content : []
    const textParts = []
    let thinking = false
    for (const block of blocks) {
      if (!isObject(block)) continue
      if (block.type === 'text' && typeof block.text === 'string') textParts.push(block.text)
      if (block.type === 'thinking' && (typeof block.thinking === 'string' ? block.thinking.length > 0 : true)) {
        thinking = true
      }
      if (block.type === 'redacted_thinking') thinking = true
    }
    return { text: textParts.join('\n').trim(), thinking }
  }
  const choice = Array.isArray(json.choices) ? json.choices[0] : undefined
  const msg = isObject(choice?.message) ? choice.message : undefined
  let text = ''
  if (typeof msg?.content === 'string') {
    text = msg.content.trim()
  } else if (Array.isArray(msg?.content)) {
    text = msg.content
      .filter((item) => isObject(item) && typeof item.text === 'string')
      .map((item) => item.text)
      .join('\n')
      .trim()
  }
  const reasoningStr = typeof msg?.reasoning_content === 'string'
    ? msg.reasoning_content
    : typeof msg?.reasoning === 'string'
      ? msg.reasoning
      : ''
  const reasoningTokens = Number(json.usage?.completion_tokens_details?.reasoning_tokens ?? 0)
  const thinking = reasoningStr.trim().length > 0 || (Number.isFinite(reasoningTokens) && reasoningTokens > 0)
  return { text, thinking }
}

/** 从响应文本里抽取报错消息。 */
export function extractErrorMessage(json, rawText) {
  if (isObject(json)) {
    if (typeof json.error === 'string' && json.error.trim().length > 0) return json.error.trim()
    if (isObject(json.error) && typeof json.error.message === 'string' && json.error.message.trim().length > 0) {
      return json.error.message.trim()
    }
    if (typeof json.message === 'string' && json.message.trim().length > 0) return json.message.trim()
    if (isObject(json.base_resp) && typeof json.base_resp.status_msg === 'string' && json.base_resp.status_msg.trim().length > 0) {
      return json.base_resp.status_msg.trim()
    }
  }
  return String(rawText ?? '').trim().slice(0, 300)
}

/** 识别应该短路中止的错误（额度耗尽、无权限、鉴权失败、模型不存在）。 */
function isBlockingError(status, errText) {
  if (status === 401 || status === 403 || status === 429) return true
  const text = String(errText ?? '')
  if (isRetiredError(status, text)) return true
  const lower = text.toLowerCase()
  return /quota|rate.?limit|insufficient|unauthorized|forbidden|permission|model.?not.?found|does not exist|未开放|无权限|权限不足|余额不足|套餐/.test(lower)
}

/** 识别接口是否明确表示这个模型已下线 / 不再提供。 */
function isRetiredError(status, errText) {
  if (status !== 404 && status !== 410) return false
  return /no longer available|deprecated|retired|discontinued|已下线|已停用|停售|下线/.test(String(errText ?? '').toLowerCase())
}

/** 识别接口是否表示当前 Key / 套餐无权使用这个模型（401 / 403，或文案里提到升级套餐）。 */
export function isAccessDeniedError(status, errText) {
  if (status === 401 || status === 403) return true
  return /does not have access|upgrade to|higher-tier|无权|套餐|未开通|未授权/.test(String(errText ?? '').toLowerCase())
}

/** 识别 400 是否明确表示不支持图片输入。 */
function isVisionRejectedError(errText) {
  const lower = String(errText ?? '').toLowerCase()
  return /image|vision|multimodal|content\.type|media_type|image_url|仅支持文本|不支持图|取值范围\s*\[\s*['"]text['"]\s*\]|only\s+text|unsupported\s+content/.test(lower)
}

/** 判断模型答复是否准确识别了目标纯色。 */
export function matchesColorAnswer(answerText, colorEntry) {
  const cleaned = String(answerText ?? '').trim().toLowerCase()
  if (cleaned.length === 0) return false
  if (/\b(?:cannot|can't|unable|don't see|do not see|no image|not provided|text-only|sorry)\b/.test(cleaned)) return false
  if (colorEntry.words.some((w) => new RegExp(`\\bnot\\s+${w}\\b`).test(cleaned))) return false
  // 去掉所有标点后拆词，允许短答如 "orange." / "the background color is orange"
  const words = cleaned.replace(/[^a-z]+/g, ' ').trim().split(/\s+/).filter(Boolean)
  if (words.length === 0 || words.length > 16) return false
  const hit = colorEntry.words.some((w) => words.includes(w))
  if (!hit) return false
  // 防止模型一口气列举一堆颜色碰运气
  const otherColors = ['red', 'blue', 'white', 'black', 'gray', 'grey', 'brown', 'pink', 'cyan']
    .concat(COLOR_POOL.filter((c) => c.name !== colorEntry.name).flatMap((c) => c.words))
    .filter((w) => !colorEntry.words.includes(w))
  const otherHit = otherColors.filter((w) => words.includes(w)).length
  return otherHit === 0
}

// ---------- URL 与请求发送 ----------

export function chatEndpointUrl(baseURL, api) {
  const base = String(baseURL ?? '').replace(/\/+$/, '')
  if (base.length === 0) return null
  if (api === 'anthropic-messages') {
    const root = base.replace(/\/v1$/i, '')
    return `${root}/v1/messages`
  }
  return `${base}/chat/completions`
}

function buildHeaders(target, api, apiKey) {
  const headers = { 'content-type': 'application/json', accept: 'application/json' }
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
  return headers
}

async function postChat(fetchImpl, url, headers, body, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    const rawText = await res.text()
    let json = null
    try {
      json = JSON.parse(rawText)
    } catch {
      /* 非 JSON 响应按原文本处理 */
    }
    return { ok: true, status: res.status, json, rawText }
  } catch (cause) {
    const msg = cause instanceof Error
      ? (cause.name === 'AbortError' ? `请求超时（${Math.round(timeoutMs / 1000)}s）` : cause.message)
      : String(cause)
    return { ok: false, error: msg }
  } finally {
    clearTimeout(timer)
  }
}

// ---------- 三项单项探测 ----------

function buildTextBody(api, modelId, maxTokens, extra = {}) {
  return {
    model: modelId,
    max_tokens: maxTokens,
    messages: [{ role: 'user', content: 'hi' }],
    ...extra,
  }
}

function buildVisionBody(api, modelId, pngB64) {
  if (api === 'anthropic-messages') {
    return {
      model: modelId,
      max_tokens: 2048,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: pngB64 } },
            { type: 'text', text: VISION_PROMPT },
          ],
        },
      ],
    }
  }
  return {
    model: modelId,
    max_tokens: 2048,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: `data:image/png;base64,${pngB64}` } },
          { type: 'text', text: VISION_PROMPT },
        ],
      },
    ],
  }
}

/**
 * 对单个模型执行按需在线探测。
 * @param target  { provider, baseURL, api?, headers? }
 * @param modelId 模型 id
 * @param api     已解析的协议（openai-completions | anthropic-messages）
 * @param apiKey  密钥（可为空）
 * @param opts    { want?: { cap?, efforts?, vision? }, fetchImpl?, timeoutMs?, deadline? }
 */
export async function probeModel(target, modelId, api, apiKey, opts = {}) {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch
  const probedAt = new Date().toISOString()
  if (typeof fetchImpl !== 'function') {
    return { ok: false, probedAt, api, error: '当前运行环境不支持 fetch' }
  }
  if (api !== 'openai-completions' && api !== 'anthropic-messages') {
    return { ok: false, probedAt, api, error: `暂不支持在线探测协议「${api}」` }
  }
  const url = chatEndpointUrl(target.baseURL, api)
  if (url === null) return { ok: false, probedAt, api, error: '缺少 baseURL' }

  const want = {
    cap: opts.want?.cap !== false,
    efforts: opts.want?.efforts !== false,
    vision: opts.want?.vision !== false,
  }
  const headers = buildHeaders(target, api, apiKey)
  const baseTimeout = opts.timeoutMs ?? DEFAULT_REQ_TIMEOUT_MS
  const nextTimeout = () => {
    if (typeof opts.deadline !== 'number') return baseTimeout
    const left = opts.deadline - Date.now()
    return left <= 500 ? 0 : Math.min(baseTimeout, left)
  }

  const out = {
    ok: true,
    probedAt,
    api,
    retired: undefined,
    forbidden: undefined,
    maxTokensCap: undefined,
    efforts: undefined,
    rejectedEfforts: undefined,
    acceptedEfforts: undefined,
    thinking: undefined,
    image: undefined,
    visionNote: undefined,
    errors: [],
    blocked: false,
  }

  // 1. 输出上限探测
  if (want.cap) {
    const t = nextTimeout()
    if (t === 0) {
      out.errors.push('探测超时预算已耗尽')
      return out
    }
    const res = await postChat(fetchImpl, url, headers, buildTextBody(api, modelId, PROBE_MAX_TOKENS_TEST), t)
    if (!res.ok) {
      out.errors.push(`上限探测失败：${res.error}`)
    } else if (res.status >= 200 && res.status < 300) {
      const inspected = inspectChatResponse(res.json, api)
      if (inspected.thinking) out.thinking = true
    } else {
      const errText = extractErrorMessage(res.json, res.rawText)
      if (isBlockingError(res.status, errText)) {
        out.ok = false
        out.blocked = true
        out.retired = isRetiredError(res.status, errText) || undefined
        out.forbidden = out.retired === true ? undefined : (isAccessDeniedError(res.status, errText) || undefined)
        out.error = `HTTP ${res.status}：${errText}`
        return out
      }
      if (res.status === 400 || res.status === 422) {
        const cap = parseMaxTokensCap(errText)
        if (cap !== null) out.maxTokensCap = cap
      } else {
        out.errors.push(`上限探测 HTTP ${res.status}：${errText}`)
      }
    }
  }

  // 2. 思考档位探测
  if (want.efforts) {
    const t = nextTimeout()
    if (t === 0) {
      out.errors.push('探测超时预算已耗尽')
      return out
    }
    const extra = api === 'anthropic-messages'
      ? { output_config: { effort: '__probe__' } }
      : { reasoning_effort: '__probe__' }
    const res = await postChat(fetchImpl, url, headers, buildTextBody(api, modelId, 64, extra), t)
    if (!res.ok) {
      out.errors.push(`档位探测失败：${res.error}`)
    } else if (res.status >= 200 && res.status < 300) {
      const inspected = inspectChatResponse(res.json, api)
      if (inspected.thinking) out.thinking = true
      else if (out.thinking === undefined) out.thinking = false
    } else {
      const errText = extractErrorMessage(res.json, res.rawText)
      if (isBlockingError(res.status, errText)) {
        out.ok = false
        out.blocked = true
        out.retired = isRetiredError(res.status, errText) || undefined
        out.forbidden = out.retired === true ? undefined : (isAccessDeniedError(res.status, errText) || undefined)
        out.error = `HTTP ${res.status}：${errText}`
        return out
      }
      if (res.status === 400 || res.status === 422) {
        const levels = parseAllowedEfforts(errText)
        if (levels !== null) {
          out.efforts = levels
          out.thinking = true
        }
      } else {
        out.errors.push(`档位探测 HTTP ${res.status}：${errText}`)
      }
    }
  }

  // 2b. 逐个验证：配置里有、但接口报错没有列出的档位。
  //     报错里的允许值不一定全（MiniMax 接受 minimal 却不列出），只有真被接口拒绝的才算冲突。
  if (Array.isArray(out.efforts)) {
    const toVerify = [...new Set((Array.isArray(opts.verifyEfforts) ? opts.verifyEfforts : [])
      .filter((wire) => typeof wire === 'string' && wire.length > 0 && wire !== '__probe__' && !out.efforts.includes(wire)))]
      .slice(0, 4)
    if (toVerify.length > 0) {
      out.rejectedEfforts = []
      out.acceptedEfforts = []
      for (const wire of toVerify) {
        const t = nextTimeout()
        if (t === 0) {
          out.errors.push('探测超时预算已耗尽')
          break
        }
        const extra = api === 'anthropic-messages'
          ? { output_config: { effort: wire } }
          : { reasoning_effort: wire }
        const res = await postChat(fetchImpl, url, headers, buildTextBody(api, modelId, 64, extra), t)
        if (!res.ok) {
          out.errors.push(`档位「${wire}」验证失败：${res.error}`)
          continue
        }
        if (res.status >= 200 && res.status < 300) {
          out.acceptedEfforts.push(wire)
          const inspected = inspectChatResponse(res.json, api)
          if (inspected.thinking) out.thinking = true
          continue
        }
        const errText = extractErrorMessage(res.json, res.rawText)
        if (isBlockingError(res.status, errText)) {
          out.ok = false
          out.blocked = true
          out.retired = isRetiredError(res.status, errText) || undefined
          out.forbidden = out.retired === true ? undefined : (isAccessDeniedError(res.status, errText) || undefined)
          out.error = `HTTP ${res.status}：${errText}`
          return out
        }
        if (res.status === 400 || res.status === 422) {
          out.rejectedEfforts.push({ effort: wire, status: res.status, message: errText.slice(0, 160) })
        } else {
          out.errors.push(`档位「${wire}」验证 HTTP ${res.status}：${errText}`)
        }
      }
    }
  }

  // 3. 认图探测：依次用蓝 / 红 / 橙三种纯色提问，两次答对算通过，两次答错算不支持
  if (want.vision) {
    let pass = 0
    let fail = 0
    const notes = []
    for (let i = 0; i < COLOR_POOL.length && pass < 2 && fail < 2; i += 1) {
      const color = COLOR_POOL[i]
      const t = nextTimeout()
      if (t === 0) {
        out.errors.push('探测超时预算已耗尽')
        break
      }
      const png = solidPngBase64(color.rgb[0], color.rgb[1], color.rgb[2])
      const res = await postChat(fetchImpl, url, headers, buildVisionBody(api, modelId, png), t)
      if (!res.ok) {
        out.errors.push(`认图探测失败：${res.error}`)
        continue
      }
      if (res.status >= 200 && res.status < 300) {
        const seen = inspectChatResponse(res.json, api)
        if (seen.thinking) out.thinking = true
        if (seen.text.length === 0) {
          notes.push(`${color.name}：返回 200 但没有正文（可能思考用光了 token）`)
        } else if (matchesColorAnswer(seen.text, color)) {
          pass += 1
          notes.push(`${color.name}：答对`)
        } else {
          fail += 1
          notes.push(`${color.name}：答「${seen.text.slice(0, 40)}」`)
        }
        continue
      }
      const errText = extractErrorMessage(res.json, res.rawText)
      if (isBlockingError(res.status, errText)) {
        out.ok = false
        out.blocked = true
        out.retired = isRetiredError(res.status, errText) || undefined
        out.forbidden = out.retired === true ? undefined : (isAccessDeniedError(res.status, errText) || undefined)
        out.error = `HTTP ${res.status}：${errText}`
        return out
      }
      if ((res.status === 400 || res.status === 422) && isVisionRejectedError(errText)) {
        out.image = false
        out.visionNote = `接口拒绝图片：${errText.slice(0, 120)}`
        break
      }
      out.errors.push(`认图探测 HTTP ${res.status}：${errText}`)
    }
    if (out.image === undefined) {
      const detail = notes.join('；')
      if (pass >= 2) {
        out.image = true
        out.visionNote = `认图通过（${detail}）`
      } else if (fail >= 2) {
        out.image = false
        out.visionNote = `模型未能识别纯色图片（${detail}）`
      } else if (detail.length > 0) {
        out.visionNote = `认图结果不确定（${detail}），暂不判断`
      }
    }
  }

  return out
}

// ---------- 缓存读写（probes.json） ----------

export function probesPath(homeDir) {
  return join(homeDir, 'dsh-model-refresh', 'probes.json')
}

export function loadProbeCache(homeDir) {
  try {
    const parsed = JSON.parse(readFileSync(probesPath(homeDir), 'utf8'))
    return isObject(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

export function saveProbeCache(homeDir, cache) {
  try {
    const path = probesPath(homeDir)
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, JSON.stringify(cache, null, 2) + '\n', { mode: 0o600 })
  } catch {
    /* 探测缓存写不进去不该拖垮主流程 */
  }
}

export const probeKey = (provider, id) => `${provider}::${id}`

export function getFreshProbe(cache, provider, id, nowMs = Date.now()) {
  const entry = cache[probeKey(provider, id)]
  if (!isObject(entry) || typeof entry.probedAt !== 'string') return null
  const age = nowMs - Date.parse(entry.probedAt)
  if (!Number.isFinite(age) || age > PROBE_TTL_MS) return null
  return entry
}

/** 合并新探测结果到缓存条目里（按需探测可能只测了其中 1~2 项，不能丢掉之前测出的其他项）。 */
export function mergeProbeRecord(existing, fresh) {
  const base = isObject(existing) ? { ...existing } : {}
  if (fresh.maxTokensCap !== undefined) base.maxTokensCap = fresh.maxTokensCap
  if (Array.isArray(fresh.efforts) && fresh.efforts.length > 0) base.efforts = fresh.efforts
  if (Array.isArray(fresh.rejectedEfforts)) base.rejectedEfforts = fresh.rejectedEfforts
  if (Array.isArray(fresh.acceptedEfforts)) base.acceptedEfforts = fresh.acceptedEfforts
  if (fresh.thinking === true) base.thinking = true
  else if (fresh.thinking === false && base.thinking === undefined) base.thinking = false
  if (typeof fresh.image === 'boolean') base.image = fresh.image
  if (typeof fresh.visionNote === 'string') base.visionNote = fresh.visionNote
  if (fresh.retired === true) base.retired = true
  if (fresh.forbidden === true) base.forbidden = true
  if (typeof fresh.api === 'string') base.api = fresh.api
  base.probedAt = fresh.probedAt ?? new Date().toISOString()
  return base
}

/** 有测出至少一项有效信号才写入长期缓存。 */
export function hasProbeSignal(result) {
  return isObject(result) && (
    result.maxTokensCap !== undefined
    || (Array.isArray(result.efforts) && result.efforts.length > 0)
    || typeof result.image === 'boolean'
    || result.thinking === true
    || result.retired === true
    || result.forbidden === true
  )
}

/** 以有限并发批量探测一批任务，并受 provider 级时间预算约束。 */
export async function runProbeBatch(tasks, concurrency = 3, budgetMs = DEFAULT_PROVIDER_BUDGET_MS) {
  const deadline = Date.now() + budgetMs
  const results = new Array(tasks.length)
  let cursor = 0
  const workers = Array.from({ length: Math.min(concurrency, tasks.length) }, async () => {
    while (cursor < tasks.length) {
      const idx = cursor
      cursor += 1
      if (Date.now() >= deadline) {
        results[idx] = { ok: false, skipped: true, error: '超过本次探测时间预算，已跳过' }
        continue
      }
      results[idx] = await tasks[idx](deadline)
    }
  })
  await Promise.all(workers)
  return results
}

export { DEFAULT_PROVIDER_BUDGET_MS, DEFAULT_REQ_TIMEOUT_MS, PROBE_TTL_MS }
