// Offline test suite for dsh-model-refresh: probe parsing, parameter sources, host routes,
// the agent tool and the settings-page rendering. The real plugin code is driven against a
// fake DSH host, so nothing here touches the network or the real config.
//
//   npm test                    # or: node test/run.mjs
//
// The suite needs DSH's built-in model catalog (pi-ai provider data). By default those files
// are read straight out of the installed DSH Desktop's app.asar. Override with:
//   DSH_APP_ASAR=/path/to/app.asar                  # where the app archive is
//   DSH_MODEL_REFRESH_CATALOG_ROOT=/extracted/app   # use an already-extracted app root instead

import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inflateSync } from 'node:zlib'

// ---- locate the plugin under test and DSH's built-in model catalog ----------------------
const here = dirname(fileURLToPath(import.meta.url))
const pluginDir = resolve(here, '..')
// The plugin reads the provider data (data/*.json) and the provider modules (*.js, default baseUrl).
const PROVIDERS_REL = join('node_modules', '@earendil-works', 'pi-ai', 'dist', 'providers')
const CATALOG_REL = join('node_modules', '@earendil-works', 'pi-ai', 'dist', 'providers', 'data')
if (!process.env.DSH_MODEL_REFRESH_CATALOG_ROOT) {
  const asarPath = process.env.DSH_APP_ASAR
    ?? '/Applications/DSH Desktop.app/Contents/Resources/app.asar'
  if (!existsSync(asarPath)) {
    console.error(`DSH Desktop's app.asar was not found (tried ${asarPath}).
Set DSH_APP_ASAR to the archive, or DSH_MODEL_REFRESH_CATALOG_ROOT to an already-extracted app root.`)
    process.exit(2)
  }
  const appRoot = mkdtempSync(join(tmpdir(), 'dmr-app-'))
  process.on('exit', () => rmSync(appRoot, { recursive: true, force: true }))
  const { extractDir } = await import('./lib/asar.mjs')
  const extracted = extractDir(asarPath, 'node_modules/@earendil-works/pi-ai/dist/providers', join(appRoot, PROVIDERS_REL))
  process.env.DSH_MODEL_REFRESH_CATALOG_ROOT = appRoot
  console.log(`extracted ${extracted} provider files out of app.asar`)
}
const DATA = join(process.env.DSH_MODEL_REFRESH_CATALOG_ROOT, CATALOG_REL)
const LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const probeMod = await import(`${pluginDir}/lib/probe.js`)
const sourcesMod = await import(`${pluginDir}/lib/sources.js`)
const indexMod = await import(`${pluginDir}/index.js`)

let passed = 0
let failed = 0
async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`  PASS  ${name}`)
  } catch (err) {
    failed += 1
    console.error(`  FAIL  ${name}\n   `, err)
  }
}

console.log('=== 1. lib/probe.js unit tests ===')

await test('solidPngBase64 generates valid 128x128 PNG with correct RGB pixel', async () => {
  const b64 = probeMod.solidPngBase64(255, 140, 0, 128, 128)
  const buf = Buffer.from(b64, 'base64')
  assert.deepEqual(buf.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  assert.equal(buf.subarray(12, 16).toString('ascii'), 'IHDR')
  assert.equal(buf.readUInt32BE(16), 128)
  assert.equal(buf.readUInt32BE(20), 128)
  assert.equal(buf[24], 8)
  assert.equal(buf[25], 2)
  const idatLen = buf.readUInt32BE(33)
  assert.equal(buf.subarray(37, 41).toString('ascii'), 'IDAT')
  const raw = inflateSync(buf.subarray(41, 41 + idatLen))
  assert.equal(raw.length, 128 * (1 + 128 * 3))
  assert.equal(raw[0], 0)
  assert.equal(raw[1], 255)
  assert.equal(raw[2], 140)
  assert.equal(raw[3], 0)
})

await test('parseMaxTokensCap handles MiniMax, Zhipu, Qwen, generic formats', async () => {
  assert.equal(
    probeMod.parseMaxTokensCap('invalid params, model MiniMax-M4 does not support max tokens > 262144 (2013)'),
    262144,
  )
  assert.equal(
    probeMod.parseMaxTokensCap('{"error":{"code":"1210","message":"max_tokens参数非法：限制数值范围[1,131072]"}}'),
    131072,
  )
  assert.equal(
    probeMod.parseMaxTokensCap('Range of max_tokens should be [1, 393216], got 99999999'),
    393216,
  )
  assert.equal(
    probeMod.parseMaxTokensCap('max_completion_tokens must be <= 65536'),
    65536,
  )
  assert.equal(probeMod.parseMaxTokensCap('error 400 invalid request max_tokens 99999999'), null)
})

await test('parseAllowedEfforts extracts valid DSH effort enums from errors', async () => {
  assert.deepEqual(
    probeMod.parseAllowedEfforts("Invalid value '__probe__': must be one of 'low', 'medium', 'high'"),
    ['low', 'medium', 'high'],
  )
  assert.deepEqual(
    probeMod.parseAllowedEfforts('reasoning_effort supported values are [minimal, low, medium, high, max]'),
    ['minimal', 'low', 'medium', 'high', 'max'],
  )
  assert.equal(probeMod.parseAllowedEfforts('Internal server error'), null)
  assert.equal(probeMod.parseAllowedEfforts('Only off is allowed'), null)
})

await test('matchesColorAnswer accepts target color and rejects negation or wrong colors', async () => {
  const orange = { name: 'orange', words: ['orange', 'amber', 'tangerine'] }
  assert.equal(probeMod.matchesColorAnswer('orange', orange), true)
  assert.equal(probeMod.matchesColorAnswer('The background color is orange.', orange), true)
  assert.equal(probeMod.matchesColorAnswer('amber', orange), true)
  assert.equal(probeMod.matchesColorAnswer('gray', orange), false)
  assert.equal(probeMod.matchesColorAnswer('not orange', orange), false)
  assert.equal(probeMod.matchesColorAnswer('not orange, it is blue', orange), false)
  assert.equal(probeMod.matchesColorAnswer('I cannot see the image', orange), false)
  assert.equal(probeMod.matchesColorAnswer('', orange), false)
})

await test('probeModel (OpenAI): cap + efforts + dual-color vision pass', async () => {
  let visionCalls = 0
  const fakeFetch = async (url, init) => {
    assert.equal(url, 'https://api.example.com/v1/chat/completions')
    const body = JSON.parse(init.body)
    if (body.max_tokens === 99999999) {
      return new Response(JSON.stringify({ error: { message: 'max_tokens must be in [1, 131072]' } }), { status: 400 })
    }
    if (body.reasoning_effort === '__probe__') {
      return new Response(JSON.stringify({ error: { message: "invalid reasoning_effort: allowed values are 'low', 'medium', 'high'" } }), { status: 400 })
    }
    if (Array.isArray(body.messages?.[0]?.content)) {
      visionCalls += 1
      const answer = visionCalls === 1 ? 'blue' : 'red'
      return new Response(JSON.stringify({
        choices: [{ message: { content: answer, reasoning_content: 'seeing color' } }],
        usage: { completion_tokens_details: { reasoning_tokens: 12 } },
      }), { status: 200 })
    }
    throw new Error('unexpected request')
  }
  const res = await probeMod.probeModel(
    { provider: 'example', baseURL: 'https://api.example.com/v1' },
    'demo-v1',
    'openai-completions',
    'sk-test',
    { fetchImpl: fakeFetch },
  )
  assert.equal(res.maxTokensCap, 131072)
  assert.deepEqual(res.efforts, ['low', 'medium', 'high'])
  assert.equal(res.image, true)
  assert.equal(res.thinking, true)
  assert.equal(visionCalls, 2)
})

await test('probeModel (OpenAI): lucky guess on first color, wrong on next two -> image=false after 3 colors', async () => {
  let visionCalls = 0
  const fakeFetch = async (_url, init) => {
    const body = JSON.parse(init.body)
    if (Array.isArray(body.messages?.[0]?.content)) {
      visionCalls += 1
      return new Response(JSON.stringify({ choices: [{ message: { content: 'blue' } }] }), { status: 200 })
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 })
  }
  const res = await probeMod.probeModel(
    { provider: 'example', baseURL: 'https://api.example.com/v1' },
    'blind-model',
    'openai-completions',
    'sk-test',
    { want: { cap: false, efforts: false, vision: true }, fetchImpl: fakeFetch },
  )
  assert.equal(res.image, false)
  assert.equal(visionCalls, 3)
  assert.match(res.visionNote, /未能识别纯色图片/)
})

await test('probeModel (OpenAI): empty content from truncated thinking -> image=undefined (unknown)', async () => {
  const fakeFetch = async () => new Response(JSON.stringify({
    choices: [{ message: { content: '', reasoning_content: 'thinking forever...' } }],
  }), { status: 200 })
  const res = await probeMod.probeModel(
    { provider: 'example', baseURL: 'https://api.example.com/v1' },
    'trunc-model',
    'openai-completions',
    'sk-test',
    { want: { cap: false, efforts: false, vision: true }, fetchImpl: fakeFetch },
  )
  assert.equal(res.image, undefined)
  assert.equal(res.thinking, true)
  assert.match(res.visionNote, /暂不判断/)
})

await test('probeModel (Anthropic): uses /v1/messages + x-api-key + anthropic-version', async () => {
  let seenUrl = ''
  let seenHeaders = null
  const fakeFetch = async (url, init) => {
    seenUrl = url
    seenHeaders = init.headers
    const body = JSON.parse(init.body)
    if (body.max_tokens === 99999999) {
      return new Response(JSON.stringify({ error: { message: 'does not support max tokens > 262144 (2013)' } }), { status: 400 })
    }
    return new Response(JSON.stringify({
      content: [
        { type: 'thinking', thinking: 'hmm' },
        { type: 'text', text: 'ok' },
      ],
    }), { status: 200 })
  }
  const res = await probeMod.probeModel(
    { provider: 'minimax-cn', baseURL: 'https://api.minimaxi.com/anthropic' },
    'MiniMax-M4',
    'anthropic-messages',
    'sk-ant',
    { want: { cap: true, efforts: true, vision: false }, fetchImpl: fakeFetch },
  )
  assert.equal(seenUrl, 'https://api.minimaxi.com/anthropic/v1/messages')
  assert.equal(seenHeaders['x-api-key'], 'sk-ant')
  assert.equal(seenHeaders['anthropic-version'], '2023-06-01')
  assert.equal(res.maxTokensCap, 262144)
  assert.equal(res.thinking, true)
})

await test('probeModel short-circuits on 429 quota error', async () => {
  let calls = 0
  const fakeFetch = async () => {
    calls += 1
    return new Response(JSON.stringify({ error: { message: 'quota exhausted' } }), { status: 429 })
  }
  const res = await probeMod.probeModel(
    { provider: 'example', baseURL: 'https://api.example.com/v1' },
    'm-429',
    'openai-completions',
    'sk-test',
    { fetchImpl: fakeFetch },
  )
  assert.equal(calls, 1)
  assert.equal(res.blocked, true)
  assert.match(res.error, /HTTP 429/)
})

await test('probeModel marks retired on 404 "no longer available" and keeps probing none further', async () => {
  let calls = 0
  const fakeFetch = async () => {
    calls += 1
    return new Response(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'The model "old-m" is no longer available. (2069)' } }), { status: 404 })
  }
  const res = await probeMod.probeModel(
    { provider: 'example', baseURL: 'https://api.example.com/anthropic' },
    'old-m',
    'anthropic-messages',
    'sk-test',
    { fetchImpl: fakeFetch },
  )
  assert.equal(calls, 1)
  assert.equal(res.blocked, true)
  assert.equal(res.retired, true)
  assert.equal(probeMod.hasProbeSignal(res), true)
  const merged = probeMod.mergeProbeRecord({ maxTokensCap: 196608 }, res)
  assert.equal(merged.retired, true)
})

await test('probeModel marks forbidden (not retired) on 403 "subscription does not have access" and sends one request', async () => {
  let calls = 0
  const fakeFetch = async () => {
    calls += 1
    return new Response(JSON.stringify({ error: { message: 'Your current subscription does not have access to fast-model. Upgrade to higher-tier plans.' } }), { status: 403 })
  }
  const res = await probeMod.probeModel(
    { provider: 'example', baseURL: 'https://api.example.com/coding/v1' },
    'fast-model',
    'openai-completions',
    'sk-test',
    { fetchImpl: fakeFetch },
  )
  assert.equal(calls, 1)
  assert.equal(res.blocked, true)
  assert.equal(res.retired, undefined)
  assert.equal(res.forbidden, true)
  assert.equal(probeMod.hasProbeSignal(res), true)
  const merged = probeMod.mergeProbeRecord({ maxTokensCap: 196608 }, res)
  assert.equal(merged.forbidden, true)
  assert.equal(merged.maxTokensCap, 196608)
})

await test('effortsListToMap: "none" becomes off:"none" (wire value), "off" stays off:"off"', () => {
  const zai = probeMod.effortsListToMap(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
  assert.deepEqual(zai, { off: 'none', minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' })
  const toggle = probeMod.effortsListToMap(['off', 'high'])
  assert.deepEqual(toggle, { off: 'off', high: 'high' })
  const mini = probeMod.effortsListToMap(['low', 'medium', 'high', 'xhigh', 'max'])
  assert.equal(Object.prototype.hasOwnProperty.call(mini, 'off'), false)
})

await test('catalogProviderMeta derives api + baseUrl for the four real providers', () => {
  const expect = {
    'minimax-cn': ['anthropic-messages', 'https://api.minimaxi.com/anthropic'],
    'zai-coding-cn': ['openai-completions', 'https://open.bigmodel.cn/api/coding/paas/v4'],
    'kimi-coding': ['openai-completions', 'https://api.kimi.com/coding/v1'],
    'xiaomi-token-plan-cn': ['openai-completions', 'https://token-plan-cn.xiaomimimo.com/v1'],
  }
  for (const [provider, [api, baseUrl]] of Object.entries(expect)) {
    const meta = sourcesMod.catalogProviderMeta(provider)
    assert.equal(meta.api, api, `${provider} api`)
    assert.equal(meta.baseUrl, baseUrl, `${provider} baseUrl`)
  }
  assert.equal(sourcesMod.catalogProviderMeta('no-such-provider-x').api, undefined)
})

console.log('\n=== 2. lib/sources.js unit tests ===')

await test('fetchEndpointMeta parses rich Kimi-style /models payload', async () => {
  const fakeFetch = async (url) => {
    assert.equal(url, 'https://api.kimi.com/coding/v1/models')
    return new Response(JSON.stringify({
      data: [{
        id: 'k3.2-next',
        display_name: 'Kimi K3.2 Next',
        context_length: 1048576,
        max_output_tokens: 131072,
        supports_reasoning: true,
        supports_image_in: true,
        think_efforts: { valid_efforts: ['low', 'high', 'max'] },
      }],
    }), { status: 200 })
  }
  const meta = await sourcesMod.fetchEndpointMeta(
    { provider: 'kimi-coding', baseURL: 'https://api.kimi.com/coding/v1' },
    'sk-k',
    'openai-completions',
    { fetchImpl: fakeFetch },
  )
  assert.deepEqual(meta.models['k3.2-next'], {
    name: 'Kimi K3.2 Next',
    contextWindow: 1048576,
    maxTokens: 131072,
    input: ['text', 'image'],
    reasoningEfforts: { low: 'low', high: 'high', max: 'max' },
  })
})

await test('lookupModelsDev matches the coding-plan providers and filters output >= context', async () => {
  // Trimmed extract of https://models.dev/api.json (only the three models looked up below).
  const raw = JSON.parse(readFileSync(join(here, 'fixtures', 'models-dev.sample.json'), 'utf8'))
  const tmpHome = mkdtempSync(join(tmpdir(), 'dmr-mdev-'))
  try {
    const fakeFetch = async () => new Response(JSON.stringify(raw), { status: 200 })
    const cache = await sourcesMod.loadModelsDev(tmpHome, { fetchImpl: fakeFetch, fetchRemote: true })
    assert.ok(cache && cache.providers)

    const m4 = sourcesMod.lookupModelsDev(
      cache,
      { provider: 'minimax-cn', baseURL: 'https://api.minimaxi.com/anthropic' },
      'MiniMax-M4',
    )
    assert.equal(m4?.contextWindow, 1000000)
    assert.equal(m4?.maxTokens, 262144)
    assert.deepEqual(m4?.input, ['text', 'image'])
    assert.deepEqual(m4?.reasoningEfforts, { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' })

    const k31 = sourcesMod.lookupModelsDev(
      cache,
      { provider: 'kimi-coding', baseURL: 'https://api.kimi.com/coding/v1' },
      'k3.1-pro',
    )
    assert.equal(k31?.contextWindow, 1048576)
    assert.equal(k31?.maxTokens, undefined) // output === context dropped!
    assert.deepEqual(k31?.input, ['text', 'image'])
    assert.deepEqual(k31?.reasoningEfforts, { low: 'low', high: 'high', max: 'max' })

    const glm54 = sourcesMod.lookupModelsDev(
      cache,
      { provider: 'zai-coding-cn', baseURL: 'https://open.bigmodel.cn/api/coding/paas/v4' },
      'glm-5.4',
    )
    assert.equal(glm54?.contextWindow, 1000000)
    assert.equal(glm54?.maxTokens, 131072)
  } finally {
    rmSync(tmpHome, { recursive: true, force: true })
  }
})

await test('inferSiblingCompat distinguishes effort vs toggle siblings in real DSH catalogs', async () => {
  const zaiEffort = sourcesMod.inferSiblingCompat('zai-coding-cn', 'openai-completions', true)
  assert.equal(zaiEffort?.thinkingFormat, 'zai')
  assert.equal(zaiEffort?.supportsReasoningEffort, true)

  const kimiEffort = sourcesMod.inferSiblingCompat('kimi-coding', 'openai-completions', true)
  assert.equal(kimiEffort?.thinkingFormat, 'openai')
  assert.equal(kimiEffort?.supportsReasoningEffort, true)

  const kimiToggle = sourcesMod.inferSiblingCompat('kimi-coding', 'openai-completions', false)
  assert.equal(kimiToggle?.thinkingFormat, 'deepseek')
  assert.equal(kimiToggle?.supportsReasoningEffort, false)
})

await test('lookupOtherCatalog finds cross-provider model by normalized id', async () => {
  const hit = sourcesMod.lookupOtherCatalog('custom-proxy', 'glm-5.3')
  assert.ok(hit)
  assert.equal(hit.contextWindow, 1000000)
  assert.equal(hit.maxTokens, 131072)
})

console.log('\n=== 3. index.js end-to-end integration tests ===')

const catFiles = new Map()
const fileOf = (provider) => {
  if (!catFiles.has(provider)) {
    const out = new Map()
    try {
      const parsed = JSON.parse(readFileSync(join(DATA, `${provider}.json`), 'utf8'))
      for (const [api, group] of Object.entries(parsed)) {
        for (const [key, model] of Object.entries(group)) {
          const id = model.id ?? key.replace(/^.*:/, '')
          if (!out.has(id)) out.set(id, [])
          out.get(id).push({ ...model, id, api })
        }
      }
    } catch {}
    catFiles.set(provider, out)
  }
  return catFiles.get(provider)
}
const toEntry = (model) => (typeof model === 'string' ? { id: model } : { ...model })

const supportedLevels = (entry, raw) => {
  if (entry.reasoningEfforts === false) return []
  if (entry.reasoningEfforts === undefined && raw?.reasoning !== true) return []
  let map
  if (entry.reasoningEfforts === undefined) {
    map = raw.thinkingLevelMap ?? {}
  } else {
    map = {}
    for (const level of LEVELS) {
      const wire = entry.reasoningEfforts[level]
      if (wire === undefined) map[level] = null
      else if (wire !== null) map[level] = wire
    }
  }
  return LEVELS.filter((level) => {
    const mapped = map[level]
    if (mapped === null) return false
    if (level === 'xhigh' || level === 'max') return mapped !== undefined
    return true
  })
}

function makeHost(initial, opts = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dmr-v05-host-'))
  process.env.DSH_HOME = home
  const state = { config: { providers: structuredClone(initial) }, edits: 0, rejected: new Set() }
  const remote = opts.remote || {}
  const llm = {
    listConfigurableProviders: () => Object.keys(state.config.providers)
      .map((provider) => ({ provider, settingsNs: 'cordis', settingsPath: ['providers', provider] })),
    discoverModels: async (_ns, options) => {
      if (options.provider !== undefined) {
        const profile = state.config.providers[options.provider]
        return [...fileOf(options.provider).values()].flat()
          .filter((model) => model.api === (profile.api ?? model.api))
          .map((model) => ({ id: model.id, name: model.name, contextWindow: model.contextWindow, maxTokens: model.maxTokens, inputModalities: model.input }))
      }
      const provider = Object.keys(state.config.providers)
        .find((name) => state.config.providers[name].baseURL === options.baseURL)
      if (provider === undefined || !Array.isArray(remote[provider])) throw new Error(`${options.api}：接口不通`)
      return remote[provider].map((id) => ({ id }))
    },
    resolveModelInfo: async (provider, id) => {
      if (state.rejected.has(id)) throw new Error(`model "${id}" is not available`)
      const profile = state.config.providers[provider]
      const entry = profile.models.map(toEntry).find((item) => item.id === id)
      if (entry === undefined) throw new Error(`model "${id}" is not configured`)
      if (opts.rejectModel && opts.rejectModel(provider, entry)) {
        throw new Error(opts.rejectModel(provider, entry))
      }
      const raws = fileOf(provider).get(id) ?? []
      const raw = raws.find((item) => item.api === profile.api) ?? raws[0]
      const levels = supportedLevels(entry, raw)
      return {
        provider,
        id,
        name: entry.name ?? raw?.name ?? id,
        inputModalities: entry.input ?? raw?.input ?? ['text'],
        context: { contextWindow: entry.contextWindow ?? raw?.contextWindow ?? 1_000_000 },
        defaultMaxTokens: entry.maxTokens ?? raw?.maxTokens ?? 128_000,
        ...(levels.length > 0 ? { reasoning: { efforts: levels.map((level) => ({ id: level })) } } : {}),
      }
    },
  }
  const configEditor = {
    entries: () => [{ options: { id: 'cordis', config: structuredClone(state.config) } }],
    edit: async (_row, mutate) => {
      state.edits += 1
      state.config = mutate(structuredClone(state.config))
    },
  }
  const routes = new Map()
  let tool = null
  const services = {
    llm,
    configEditor,
    credentials: { resolve: async () => ({ value: 'sk-test' }) },
    tools: { register: (definition) => { tool = definition } },
  }
  const ctx = {
    get: (name) => services[name],
    effect: (setup) => setup(),
    webServer: { register: ({ path, handler }) => { routes.set(path, handler) } },
  }
  indexMod.apply(ctx, { ...(opts.pluginConfig || {}), ...(opts.fetchImpl ? { __fetch: opts.fetchImpl } : {}) })

  const call = async (path, body) => {
    const req = body === undefined ? { method: 'GET' } : (async function* () { yield Buffer.from(JSON.stringify(body)) })()
    req.method = body === undefined ? 'GET' : 'POST'
    let status = 200
    let text = ''
    const res = { writeHead: (code) => { status = code }, end: (chunk) => { text = String(chunk) } }
    const handler = routes.get(path)
    assert.ok(handler, `route ${path} not found`)
    handler(req, res)
    for (let i = 0; text === '' && i < 4000; i += 1) await new Promise((resolve) => setTimeout(resolve, 5))
    assert.notEqual(text, '', `${path} 没有返回`)
    return { status, body: JSON.parse(text) }
  }

  return {
    home,
    state,
    call,
    tool: () => tool,
    entries: (provider) => state.config.providers[provider].models,
    cleanup: () => rmSync(home, { recursive: true, force: true }),
  }
}

await test('fill auto-probes unknown model, fills cap/efforts/vision, flags contextWindow as missing, then manual set completes it', async () => {
  let visionCalls = 0
  const fakeFetch = async (url, init) => {
    if (String(url).includes('models.dev')) {
      return new Response(JSON.stringify({}), { status: 200 })
    }
    if (String(url).endsWith('/models')) {
      return new Response(JSON.stringify({ data: [{ id: 'mystery-x1' }] }), { status: 200 })
    }
    const body = JSON.parse(init.body)
    if (body.max_tokens === 99999999) {
      return new Response(JSON.stringify({ error: { message: 'max_tokens limit is [1, 65536]' } }), { status: 400 })
    }
    if (body.reasoning_effort === '__probe__') {
      return new Response(JSON.stringify({ error: { message: "supported efforts: 'low', 'medium', 'high'" } }), { status: 400 })
    }
    if (Array.isArray(body.messages?.[0]?.content)) {
      visionCalls += 1
      return new Response(JSON.stringify({
        choices: [{ message: { content: visionCalls === 1 ? 'blue' : 'red' } }],
      }), { status: 200 })
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 })
  }

  const host = makeHost(
    {
      'custom-ai': {
        api: 'openai-completions',
        baseURL: 'https://api.custom.example/v1',
        apiKeyEnv: 'CUSTOM_KEY',
        models: [{ id: 'mystery-x1' }],
      },
    },
    { fetchImpl: fakeFetch },
  )

  try {
    const fillRes = await host.call('/dsh-model-refresh/fill.json', { providers: ['custom-ai'] })
    assert.equal(fillRes.body.ok, true)
    const entry = host.entries('custom-ai')[0]
    assert.equal(entry.maxTokens, 65536)
    assert.deepEqual(entry.input, ['text', 'image'])
    assert.deepEqual(entry.reasoningEfforts, { low: 'low', medium: 'medium', high: 'high' })
    assert.equal(entry.contextWindow, undefined)

    const st1 = await host.call('/dsh-model-refresh/status.json')
    const m1 = st1.body.providers[0].models[0]
    assert.deepEqual(m1.missing, ['contextWindow'])

    const setRes = await host.call('/dsh-model-refresh/set.json', {
      provider: 'custom-ai',
      id: 'mystery-x1',
      params: { name: 'Mystery X1', contextWindow: 262144 },
    })
    assert.equal(setRes.body.ok, true)
    assert.equal(host.entries('custom-ai')[0].contextWindow, 262144)
    assert.equal(host.entries('custom-ai')[0].name, 'Mystery X1')

    const st2 = await host.call('/dsh-model-refresh/status.json')
    assert.deepEqual(st2.body.providers[0].models[0].missing, [])
  } finally {
    host.cleanup()
  }
})

await test('explicit probe detects config mismatch (maxTokens > cap, text-only vs vision=true) and set fixes it', async () => {
  let visionCalls = 0
  const fakeFetch = async (_url, init) => {
    const body = JSON.parse(init.body)
    if (body.max_tokens === 99999999) {
      return new Response(JSON.stringify({ error: { message: 'max tokens > 262144 (2013)' } }), { status: 400 })
    }
    if (body.reasoning_effort === '__probe__') {
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 })
    }
    if (Array.isArray(body.messages?.[0]?.content)) {
      visionCalls += 1
      return new Response(JSON.stringify({
        choices: [{ message: { content: visionCalls === 1 ? 'blue' : 'red' } }],
      }), { status: 200 })
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 })
  }

  const host = makeHost(
    {
      'custom-ai': {
        api: 'openai-completions',
        baseURL: 'https://api.custom.example/v1',
        apiKeyEnv: 'CUSTOM_KEY',
        models: [{
          id: 'over-spec-model',
          contextWindow: 1000000,
          maxTokens: 524288,
          input: ['text'],
          reasoningEfforts: { low: 'low', high: 'high' },
        }],
      },
    },
    { fetchImpl: fakeFetch },
  )

  try {
    const probeRes = await host.call('/dsh-model-refresh/probe.json', { providers: ['custom-ai'] })
    assert.equal(probeRes.body.ok, true)
    const diffs = probeRes.body.results[0].diffs
    assert.equal(diffs.length, 2)
    const maxDiff = diffs.find((d) => d.field === 'maxTokens')
    const imgDiff = diffs.find((d) => d.field === 'input')
    assert.deepEqual(maxDiff.suggestedParams, { maxTokens: 262144 })
    assert.deepEqual(imgDiff.suggestedParams, { input: ['text', 'image'] })

    const s1 = await host.call('/dsh-model-refresh/set.json', {
      provider: 'custom-ai',
      id: 'over-spec-model',
      params: { ...maxDiff.suggestedParams, ...imgDiff.suggestedParams },
    })
    assert.equal(s1.body.ok, true)

    const st = await host.call('/dsh-model-refresh/status.json')
    assert.deepEqual(st.body.providers[0].models[0].diffs, [])
  } finally {
    host.cleanup()
  }
})

await test('probe on a retired model and a plan-locked model: flagged, no diffs, one request each', async () => {
  let chatCalls = 0
  const fakeFetch = async (url, init) => {
    if (String(url).includes('models.dev')) return new Response(JSON.stringify({}), { status: 200 })
    if (String(url).endsWith('/models')) {
      return new Response(JSON.stringify({ data: [{ id: 'old-model' }, { id: 'vip-model' }] }), { status: 200 })
    }
    if (String(url).endsWith('/chat/completions')) {
      chatCalls += 1
      const body = JSON.parse(init.body)
      if (body.model === 'vip-model') {
        return new Response(JSON.stringify({ error: { message: 'Your current subscription does not have access to vip-model. Upgrade to higher-tier plans.' } }), { status: 403 })
      }
      return new Response(JSON.stringify({ error: { message: 'The model "old-model" is no longer available. (2069)' } }), { status: 404 })
    }
    throw new Error(`unexpected request ${url}`)
  }
  const host = makeHost(
    {
      'custom-ai': {
        api: 'openai-completions',
        baseURL: 'https://api.custom.example/v1',
        apiKeyEnv: 'CUSTOM_KEY',
        models: [
          { id: 'old-model', contextWindow: 200000, maxTokens: 8192, input: ['text'], reasoningEfforts: { low: 'low', high: 'high' } },
          { id: 'vip-model', contextWindow: 200000, maxTokens: 8192, input: ['text'] },
        ],
      },
    },
    { fetchImpl: fakeFetch },
  )
  try {
    const probeRes = await host.call('/dsh-model-refresh/probe.json', { providers: ['custom-ai'] })
    assert.equal(probeRes.body.ok, true)
    assert.deepEqual(probeRes.body.results[0].retired, ['old-model'])
    assert.deepEqual(probeRes.body.results[0].forbidden, ['vip-model'])
    assert.equal(chatCalls, 2)
    const st = await host.call('/dsh-model-refresh/status.json')
    const model = st.body.providers[0].models[0]
    assert.equal(model.probe.retired, true)
    assert.deepEqual(model.diffs, [])
    assert.match(JSON.stringify(model), /已下线/)
    const vip = st.body.providers[0].models[1]
    assert.equal(vip.forbidden, true)
    assert.equal(vip.probe.forbidden, true)
    assert.deepEqual(vip.diffs, [])
    assert.match(JSON.stringify(vip), /无权使用/)
  } finally {
    host.cleanup()
  }
})

await test('refresh skips flagged models (retired / forbidden); prune re-checks, removes only still-blocked ones, keeps recovered ones', async () => {
  const recovered = new Set()
  const chatCalls = []
  const fakeFetch = async (url, init) => {
    if (String(url).includes('models.dev')) return new Response(JSON.stringify({}), { status: 200 })
    if (String(url).endsWith('/models')) {
      return new Response(JSON.stringify({ data: [{ id: 'alive' }, { id: 'old-model' }, { id: 'back-model' }, { id: 'vip-model' }] }), { status: 200 })
    }
    if (String(url).endsWith('/chat/completions')) {
      const body = JSON.parse(init.body)
      chatCalls.push(body.model)
      if (body.model === 'vip-model' && !recovered.has('vip-model')) {
        return new Response(JSON.stringify({ error: { message: 'Your current subscription does not have access to vip-model.' } }), { status: 403 })
      }
      if ((body.model === 'old-model' || body.model === 'back-model') && !recovered.has(body.model)) {
        return new Response(JSON.stringify({ error: { message: `The model "${body.model}" is no longer available. (2069)` } }), { status: 404 })
      }
      return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { completion_tokens: 1 } }), { status: 200 })
    }
    throw new Error(`unexpected request ${url}`)
  }
  const host = makeHost(
    { 'custom-ai': { api: 'openai-completions', baseURL: 'https://api.custom.example/v1', apiKeyEnv: 'CUSTOM_KEY', models: [{ id: 'alive' }] } },
    { fetchImpl: fakeFetch, remote: { 'custom-ai': ['alive', 'old-model', 'back-model', 'vip-model'] } },
  )
  try {
    const ids = () => host.entries('custom-ai').map((entry) => (typeof entry === 'string' ? entry : entry.id)).sort()
    // A. 第一次刷新：四个模型都进列表
    const first = await host.call('/dsh-model-refresh/refresh.json', { providers: ['custom-ai'] })
    assert.equal(first.body.ok, true)
    assert.deepEqual(ids(), ['alive', 'back-model', 'old-model', 'vip-model'])
    // B. 显式探测：记下「已下线」和「无权使用」
    const probe = await host.call('/dsh-model-refresh/probe.json', { providers: ['custom-ai'] })
    assert.equal(probe.body.ok, true)
    assert.deepEqual(probe.body.results[0].retired.sort(), ['back-model', 'old-model'])
    assert.deepEqual(probe.body.results[0].forbidden, ['vip-model'])
    const st1 = await host.call('/dsh-model-refresh/status.json')
    assert.deepEqual(st1.body.providers[0].unusable.sort(), ['back-model', 'old-model', 'vip-model'])
    assert.equal(st1.body.providers[0].counts.unusable, 3)
    // C. 再刷新：列表里已被标记的模型原样留着并照实报告，不再对它们发请求
    chatCalls.length = 0
    const second = await host.call('/dsh-model-refresh/refresh.json', { providers: ['custom-ai'] })
    assert.equal(second.body.ok, true)
    assert.deepEqual(second.body.results[0].skipped, [])
    const unusable = second.body.results[0].unusable
    assert.deepEqual(unusable.map((item) => item.id).sort(), ['back-model', 'old-model', 'vip-model'])
    assert.ok(unusable.every((item) => /下线|无权使用/.test(item.reason)), JSON.stringify(unusable))
    assert.deepEqual(chatCalls.filter((id) => id !== 'alive'), [], '被标记的模型刷新时不应再发请求')
    assert.deepEqual(ids(), ['alive', 'back-model', 'old-model', 'vip-model'])
    // D. back-model 恢复可用；prune 重新实测后只移除仍不可用的两个
    recovered.add('back-model')
    const pruned = await host.call('/dsh-model-refresh/prune.json', { providers: ['custom-ai'] })
    assert.equal(pruned.body.ok, true)
    const removed = pruned.body.results[0].removed
    assert.deepEqual(removed.map((item) => item.id).sort(), ['old-model', 'vip-model'])
    assert.match(removed.find((item) => item.id === 'vip-model').reason, /无权使用/)
    assert.match(removed.find((item) => item.id === 'old-model').reason, /下线/)
    assert.deepEqual(pruned.body.results[0].kept, ['back-model'])
    assert.deepEqual(pruned.body.results[0].unconfirmed, [])
    assert.deepEqual(ids(), ['alive', 'back-model'])
    const st2 = await host.call('/dsh-model-refresh/status.json')
    assert.deepEqual(st2.body.providers[0].unusable, [])
    // E. 之后刷新：old-model / vip-model 仍在接口列表里，但标记是一天内的，不再自动加回来
    const third = await host.call('/dsh-model-refresh/refresh.json', { providers: ['custom-ai'] })
    assert.equal(third.body.ok, true)
    assert.deepEqual(third.body.results[0].skipped.map((item) => item.id).sort(), ['old-model', 'vip-model'])
    assert.deepEqual(ids(), ['alive', 'back-model'])
    // F. 工具输出
    const text = host.tool().output.render({ action: 'prune' }, pruned.body).map((part) => part.text).join('\n')
    assert.match(text, /old-model/)
    assert.match(text, /back-model/)
    assert.doesNotMatch(text, /undefined|NaN/)
  } finally {
    host.cleanup()
  }
})

await test('prune keeps everything when the endpoint rejects the key as a whole (cannot confirm)', async () => {
  const fakeFetch = async (url) => {
    if (String(url).includes('models.dev')) return new Response(JSON.stringify({}), { status: 200 })
    if (String(url).endsWith('/models')) return new Response(JSON.stringify({ data: [{ id: 'm1' }] }), { status: 200 })
    return new Response(JSON.stringify({ error: { message: 'Insufficient balance / quota exhausted' } }), { status: 429 })
  }
  const host = makeHost(
    { 'custom-ai': { api: 'openai-completions', baseURL: 'https://api.custom.example/v1', apiKeyEnv: 'CUSTOM_KEY', models: [{ id: 'm1' }] } },
    { fetchImpl: fakeFetch },
  )
  try {
    await host.call('/dsh-model-refresh/probe.json', { providers: ['custom-ai'] })
    const pruned = await host.call('/dsh-model-refresh/prune.json', { providers: ['custom-ai'] })
    assert.equal(pruned.body.ok, true)
    assert.deepEqual(pruned.body.results[0].removed, [])
    assert.deepEqual(host.entries('custom-ai').map((entry) => (typeof entry === 'string' ? entry : entry.id)), ['m1'])
  } finally {
    host.cleanup()
  }
})

await test('set.json rolls back automatically when DSH rejects the modified model', async () => {
  const host = makeHost(
    {
      'custom-ai': {
        api: 'openai-completions',
        baseURL: 'https://api.custom.example/v1',
        apiKeyEnv: 'CUSTOM_KEY',
        models: [{ id: 'strict-model', contextWindow: 128000 }],
      },
    },
    {
      rejectModel: (_p, entry) => (entry.maxTokens === 999999 ? 'simulated DSH rejection' : null),
    },
  )

  try {
    const res = await host.call('/dsh-model-refresh/set.json', {
      provider: 'custom-ai',
      id: 'strict-model',
      params: { maxTokens: 999999 },
    })
    assert.equal(res.status, 400)
    assert.equal(res.body.ok, false)
    assert.match(res.body.error, /已恢复成写入前的配置/)
    assert.equal(host.entries('custom-ai')[0].maxTokens, undefined)
    assert.equal(host.entries('custom-ai')[0].contextWindow, 128000)
  } finally {
    host.cleanup()
  }
})

await test('refresh saves snapshot, fills endpoint metadata + catalog + sibling compat, restore works', async () => {
  const fakeFetch = async (url) => {
    if (String(url).includes('models.dev')) return new Response(JSON.stringify({}), { status: 200 })
    if (String(url).endsWith('/models')) {
      return new Response(JSON.stringify({
        data: [
          { id: 'k3', display_name: 'Kimi K3 Live', context_length: 1048576, supports_reasoning: true, supports_image_in: true, think_efforts: { valid_efforts: ['low', 'high', 'max'] } },
          { id: 'k4-preview', display_name: 'Kimi K4 Preview', context_length: 524288, max_output_tokens: 65536, supports_reasoning: true, supports_image_in: true, think_efforts: { valid_efforts: ['low', 'high'] } },
        ],
      }), { status: 200 })
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 })
  }

  const host = makeHost(
    {
      'kimi-coding': {
        api: 'openai-completions',
        baseURL: 'https://api.kimi.com/coding/v1',
        apiKeyEnv: 'KIMI_KEY',
        models: [{ id: 'k3', name: 'My Custom K3', contextWindow: 1048576, maxTokens: 131072 }],
      },
    },
    {
      fetchImpl: fakeFetch,
      remote: { 'kimi-coding': ['k3', 'k4-preview'] },
      pluginConfig: { probe: false },
    },
  )

  try {
    const ref = await host.call('/dsh-model-refresh/refresh.json', { providers: ['kimi-coding'] })
    assert.equal(ref.body.ok, true)
    const models = host.entries('kimi-coding')
    assert.deepEqual(models.map((m) => m.id), ['k3', 'k4-preview'])
    // k3 preserved user's custom name from snapshot + filled missing input/reasoningEfforts
    assert.equal(models[0].name, 'My Custom K3')
    assert.deepEqual(models[0].input, ['text', 'image'])
    // k4-preview got endpoint metadata + sibling compat!
    assert.equal(models[1].name, 'Kimi K4 Preview')
    assert.equal(models[1].contextWindow, 524288)
    assert.equal(models[1].maxTokens, 65536)
    assert.deepEqual(models[1].reasoningEfforts, { low: 'low', high: 'high' })
    assert.equal(models[1].compat?.thinkingFormat, 'openai')
  } finally {
    host.cleanup()
  }
})

await test('probe on a provider whose key is fully rejected (429): one blockedReason line, no per-model failure list', async () => {
  const fakeFetch = async (url) => {
    if (String(url).includes('models.dev')) return new Response(JSON.stringify({}), { status: 200 })
    if (String(url).endsWith('/models')) {
      return new Response(JSON.stringify({ data: [{ id: 'm1' }, { id: 'm2' }] }), { status: 200 })
    }
    return new Response(JSON.stringify({ error: { message: 'quota exhausted' } }), { status: 429 })
  }
  const host = makeHost(
    {
      'quota-ai': {
        api: 'openai-completions',
        baseURL: 'https://api.quota.example/v1',
        apiKeyEnv: 'QUOTA_KEY',
        models: [
          { id: 'm1', contextWindow: 100000, maxTokens: 8192, input: ['text'], reasoningEfforts: { low: 'low', high: 'high' } },
          { id: 'm2', contextWindow: 100000, maxTokens: 8192, input: ['text'], reasoningEfforts: { low: 'low', high: 'high' } },
        ],
      },
    },
    { fetchImpl: fakeFetch },
  )
  try {
    const res = await host.call('/dsh-model-refresh/probe.json', { providers: ['quota-ai'] })
    assert.equal(res.body.ok, true)
    assert.equal(res.body.results[0].blockedReason, 'HTTP 429：quota exhausted')
    assert.deepEqual(res.body.results[0].learned, [])
    const tool = host.tool()
    const val = await tool.execute({ action: 'probe', providers: ['quota-ai'] })
    const joined = tool.output.render({ action: 'probe' }, val).map((c) => c.text).join('\n')
    assert.match(joined, /在线探测全部被接口拒绝：HTTP 429：quota exhausted/)
    assert.doesNotMatch(joined, /未能测完/)
    assert.doesNotMatch(joined, /与当前配置一致|没有冲突/)
  } finally {
    host.cleanup()
  }
})

await test('agent tool model_list_refresh handles status/set/unknown action and renders text', async () => {
  const host = makeHost(
    {
      'custom-ai': {
        api: 'openai-completions',
        baseURL: 'https://api.custom.example/v1',
        apiKeyEnv: 'CUSTOM_KEY',
        models: [{ id: 'm1' }],
      },
    },
    { pluginConfig: { probe: false, modelsDev: false } },
  )

  try {
    const tool = host.tool()
    assert.ok(tool)
    const stVal = await tool.execute({ action: 'status' })
    const stText = tool.output.render({ action: 'status' }, stVal)[0].text
    assert.match(stText, /custom-ai/)
    assert.match(stText, /需手动补/)

    const setVal = await tool.execute({
      action: 'set',
      provider: 'custom-ai',
      model: 'm1',
      params: { contextWindow: 128000, maxTokens: 32768, input: ['text'], reasoningEfforts: false },
    })
    const setText = tool.output.render({ action: 'set' }, setVal)[0].text
    assert.match(setText, /已更新模型/)

    await assert.rejects(
      () => tool.execute({ action: 'bogus_action' }),
      /不认识的 action/,
    )
  } finally {
    host.cleanup()
  }
})

// 与 DSH 的 dsh-util-values walkJsonValue 同一套规则：undefined（对象的值或数组的元素）、非有限数、-0、
// 非普通对象（类实例、数组上的多余属性）都会让工具输出被整份拒收。
const isLosslessJson = (value) => {
  if (value === null) return true
  if (typeof value === 'boolean' || typeof value === 'string') return true
  if (typeof value === 'number') return Number.isFinite(value) && !Object.is(value, -0)
  if (typeof value !== 'object') return false
  if (Array.isArray(value)) {
    return Reflect.ownKeys(value).length === value.length + 1 && value.every(isLosslessJson)
  }
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return false
  return Object.values(value).every(isLosslessJson)
}

await test('probe reports only real conflicts as diffs; higher cap and extra API-accepted levels are notes', async () => {
  const fakeFetch = async (url, init) => {
    if (String(url).includes('models.dev')) return new Response(JSON.stringify({}), { status: 200 })
    if (String(url).endsWith('/models')) {
      return new Response(JSON.stringify({ data: [{ id: 'm-cap-low' }, { id: 'm-over' }] }), { status: 200 })
    }
    const body = JSON.parse(init.body)
    if (body.max_tokens === 99999999) {
      return new Response(
        JSON.stringify({ error: { message: `range of max_tokens is [1, ${body.model === 'm-over' ? 65536 : 196608}]` } }),
        { status: 400 },
      )
    }
    if (body.reasoning_effort === '__probe__') {
      return new Response(
        JSON.stringify({ error: { message: "supported efforts: 'low', 'medium', 'high', 'xhigh', 'max'" } }),
        { status: 400 },
      )
    }
    if (body.reasoning_effort === 'ultra') {
      return new Response(JSON.stringify({ error: { message: 'invalid reasoning_effort: ultra' } }), { status: 400 })
    }
    if (Array.isArray(body.messages?.[0]?.content)) {
      return new Response(JSON.stringify({ choices: [{ message: { content: 'i cannot see any image' } }] }), { status: 200 })
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 })
  }
  const host = makeHost(
    {
      'custom-ai': {
        api: 'openai-completions',
        baseURL: 'https://api.custom.example/v1',
        apiKeyEnv: 'CUSTOM_KEY',
        models: [
          {
            id: 'm-cap-low',
            contextWindow: 200000,
            maxTokens: 131072,
            input: ['text'],
            reasoningEfforts: { minimal: 'low', low: 'low', medium: 'medium', high: 'high' },
          },
          {
            id: 'm-over',
            contextWindow: 200000,
            maxTokens: 200000,
            input: ['text'],
            reasoningEfforts: { low: 'low', high: 'ultra' },
          },
          {
            id: 'm-unlisted',
            contextWindow: 200000,
            maxTokens: 131072,
            input: ['text'],
            // 接口报错没有列出 minimal，但实际接受：不能算冲突
            reasoningEfforts: { minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
          },
        ],
      },
    },
    { fetchImpl: fakeFetch },
  )

  try {
    const res = await host.call('/dsh-model-refresh/probe.json', { providers: ['custom-ai'] })
    assert.equal(res.body.ok, true)
    const { diffs, notes } = res.body.results[0]
    assert.deepEqual(diffs.map((d) => `${d.id}:${d.field}`), ['m-over:maxTokens', 'm-over:reasoningEfforts'])
    assert.equal(diffs[0].severity, 'error')
    assert.match(diffs[1].reason, /接口实测拒绝/)
    assert.deepEqual(diffs[1].suggestedParams, { reasoningEfforts: { low: 'low' } })
    assert.deepEqual(notes.map((d) => `${d.id}:${d.field}`), [
      'm-cap-low:maxTokens',
      'm-cap-low:reasoningEfforts',
      'm-unlisted:maxTokens',
      'm-unlisted:reasoningEfforts',
    ])
    assert.equal(notes[0].suggestedParams.maxTokens, 196608)
    assert.deepEqual(notes[1].suggestedParams.reasoningEfforts, {
      minimal: 'low',
      low: 'low',
      medium: 'medium',
      high: 'high',
      xhigh: 'xhigh',
      max: 'max',
    })
    assert.match(notes[3].reason, /没有列出当前配置的「minimal」，逐个实测接口接受/)
    assert.equal(notes[3].suggestedParams, undefined)
    assert.deepEqual(res.body.results[0].learned.find((item) => item.id === 'm-unlisted')?.rejectedEfforts, [])

    const tool = host.tool()
    const val = await tool.execute({ action: 'probe', provider: 'custom-ai' })
    assert.ok(isLosslessJson(val))
    const joined = tool.output.render({ action: 'probe' }, val).map((c) => c.text).join('\n')
    assert.match(joined, /实测与当前配置有冲突/)
    assert.match(joined, /仅供参考/)
  } finally {
    host.cleanup()
  }
})

await test('agent tool output is lossless JSON for every action (DSH rejects undefined values and array holes)', async () => {
  const fakeFetch = async (url) => {
    if (String(url).includes('models.dev')) return new Response(JSON.stringify({}), { status: 200 })
    if (String(url).endsWith('/models')) {
      return new Response(JSON.stringify({ data: [{ id: 'm1' }] }), { status: 200 })
    }
    return new Response(JSON.stringify({ error: { message: 'unsupported' } }), { status: 400 })
  }
  const host = makeHost(
    {
      'custom-ai': {
        api: 'openai-completions',
        baseURL: 'https://api.custom.example/v1',
        apiKeyEnv: 'CUSTOM_KEY',
        models: [{ id: 'm1' }, 'glm-5.3'],
      },
    },
    { fetchImpl: fakeFetch, remote: { 'custom-ai': ['m1', 'm2'] } },
  )

  try {
    const tool = host.tool()
    const outputs = {
      status: await tool.execute({ action: 'status' }),
      preview: await tool.execute({ action: 'preview', provider: 'custom-ai' }),
      fill: await tool.execute({ action: 'fill', provider: 'custom-ai' }),
      probe: await tool.execute({ action: 'probe', provider: 'custom-ai' }),
      prune: await tool.execute({ action: 'prune', provider: 'custom-ai' }),
      refresh: await tool.execute({ action: 'refresh', provider: 'custom-ai' }),
      set: await tool.execute({
        action: 'set',
        provider: 'custom-ai',
        model: 'm1',
        params: { contextWindow: 128000 },
      }),
      restore: await tool.execute({ action: 'restore', provider: 'custom-ai' }),
    }
    for (const [action, value] of Object.entries(outputs)) {
      assert.ok(isLosslessJson(value), `action=${action} 的输出不是无损 JSON`)
    }
    // 渲染拿到的也是清理后的值，文案不依赖被丢掉的 undefined 键。
    for (const [action, value] of Object.entries(outputs)) {
      const text = tool.output.render({ action }, value).map((part) => part.text).join('\n')
      assert.ok(text.length > 0, `action=${action} 渲染为空`)
      assert.doesNotMatch(text, /undefined|NaN/)
    }
  } finally {
    host.cleanup()
  }
})

await test('fill clamps static maxTokens to smaller probed maxTokensCap and never writes reasoningEfforts=false from quiet probe', async () => {
  const fakeFetch = async (url, init) => {
    if (String(url).includes('models.dev')) {
      return new Response(JSON.stringify({
        'custom-ai': {
          id: 'custom-ai',
          models: {
            'quiet-m': {
              id: 'quiet-m',
              name: 'Quiet M',
              limit: { context: 512000, output: 200000 },
              modalities: { input: ['text'] },
            },
          },
        },
      }), { status: 200 })
    }
    if (String(url).endsWith('/models')) {
      return new Response(JSON.stringify({ data: [{ id: 'quiet-m' }] }), { status: 200 })
    }
    const body = JSON.parse(init.body)
    if (body.max_tokens === 99999999) {
      return new Response(JSON.stringify({ error: { message: 'max_tokens limit is [1, 65536]' } }), { status: 400 })
    }
    // Quiet 200 with no reasoning_content
    return new Response(JSON.stringify({ choices: [{ message: { content: 'hi' } }] }), { status: 200 })
  }

  const host = makeHost(
    {
      'custom-ai': {
        api: 'openai-completions',
        baseURL: 'https://api.custom.example/v1',
        apiKeyEnv: 'CUSTOM_KEY',
        models: [{ id: 'quiet-m' }],
      },
    },
    { fetchImpl: fakeFetch },
  )

  try {
    // First run explicit probe so probe cache has maxTokensCap=65536 and quiet thinking
    const pr = await host.call('/dsh-model-refresh/probe.json', { providers: ['custom-ai'] })
    assert.equal(pr.body.ok, true)
    // Now run fill: dev says output=200000, but probe cap=65536 -> must clamp to 65536!
    const fl = await host.call('/dsh-model-refresh/fill.json', { providers: ['custom-ai'] })
    assert.equal(fl.body.ok, true)
    const entry = host.entries('custom-ai')[0]
    assert.equal(entry.contextWindow, 512000)
    assert.equal(entry.maxTokens, 65536)
    // Must NOT write reasoningEfforts: false from a quiet probe!
    assert.equal(entry.reasoningEfforts, undefined)
  } finally {
    host.cleanup()
  }
})

await test('set.json rejects invalid params without mutating config', async () => {
  const host = makeHost(
    {
      'custom-ai': {
        api: 'openai-completions',
        baseURL: 'https://api.custom.example/v1',
        apiKeyEnv: 'CUSTOM_KEY',
        models: [{ id: 'm1', contextWindow: 128000 }],
      },
    },
    { pluginConfig: { probe: false, modelsDev: false } },
  )
  try {
    const bad1 = await host.call('/dsh-model-refresh/set.json', {
      provider: 'custom-ai',
      id: 'm1',
      params: { contextWindow: -10 },
    })
    assert.equal(bad1.status, 400)
    assert.equal(bad1.body.ok, false)
    assert.equal(host.entries('custom-ai')[0].contextWindow, 128000)

    const bad2 = await host.call('/dsh-model-refresh/set.json', {
      provider: 'custom-ai',
      id: 'm1',
      params: { reasoningEfforts: { off: 'off' } },
    })
    assert.equal(bad2.status, 400)
    assert.equal(bad2.body.ok, false)
    assert.equal(host.entries('custom-ai')[0].reasoningEfforts, undefined)
  } finally {
    host.cleanup()
  }
})

console.log('\n=== 4. client.js offline render verification ===')

await test('client.js registers settings.section slot and renders without errors', async () => {
  const code = readFileSync(`${pluginDir}/client.js`, 'utf8')
  let loadedFactory = null
  globalThis.window = {
    __ModuleLoader__: {
      load(spec) { loadedFactory = spec.factory },
    },
  }
  new Function(code)()
  assert.ok(loadedFactory)

  let hookIdx = 0
  const hookStore = []
  const fakeReact = {
    createElement(type, props, ...children) {
      return { type, props: props || {}, children }
    },
    useState(init) {
      const i = hookIdx++
      if (!(i in hookStore)) hookStore[i] = typeof init === 'function' ? init() : init
      return [hookStore[i], (v) => { hookStore[i] = typeof v === 'function' ? v(hookStore[i]) : v }]
    },
    useEffect() {},
    useCallback(cb) { return cb },
  }

  const exports = loadedFactory((id) => {
    if (id === 'react') return fakeReact
    throw new Error('unexpected require: ' + id)
  })
  let registeredSpec = null
  let registeredRender = null
  exports.apply({
    inject(_deps, cb) {
      cb({
        effect(r) { r() },
        slots: {
          inject(_name, fn2) { fn2() },
          register(spec, renderFn) {
            registeredSpec = spec
            registeredRender = renderFn
          },
        },
      })
    },
  })
  assert.equal(registeredSpec.id, 'model-refresh')
  assert.equal(registeredSpec.name, 'settings.section')

  function walk(node) {
    if (node == null || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') return String(node ?? '')
    if (Array.isArray(node)) return node.map(walk).join('')
    if (typeof node.type === 'function') return walk(node.type(node.props))
    return node.children.map(walk).join('')
  }

  hookIdx = 0
  const out1 = walk(registeredRender())
  assert.match(out1, /模型列表刷新/)
  assert.match(out1, /在线探测/)
  assert.match(out1, /补参数/)

  hookStore[0] = {
    loading: false,
    error: null,
    catalogReadable: true,
    probeEnabled: true,
    modelsDevCachedAt: '2026-12-13T00:00:00Z',
    providers: [{
      provider: 'custom-ai',
      api: 'openai-completions',
      baseURL: 'https://api.custom.example/v1',
      keyConfigured: true,
      entries: 1,
      bare: 0,
      counts: { fillable: 0, missing: 1, unpinnable: 0, error: 0, diffs: 1 },
      restorable: [],
      models: [{
        id: 'mystery-x1',
        bare: false,
        fields: {
          name: { source: 'default', value: 'mystery-x1' },
          contextWindow: { source: 'default', value: 1000000 },
          maxTokens: { source: 'probe', value: 65536 },
          input: { source: 'probe', value: ['text', 'image'] },
          reasoningEfforts: { source: 'probe', value: { low: 'low', high: 'high' } },
        },
        fill: [],
        missing: ['contextWindow'],
        diffs: [{
          field: 'maxTokens',
          severity: 'error',
          reason: '配置 524288 超过实测上限 262144',
          suggestedParams: { maxTokens: 262144 },
        }],
        probe: { probedAt: '2026-12-13T02:00:00Z' },
        note: '缺上下文窗口',
      }],
    }],
  }
  hookIdx = 0
  const out2 = walk(registeredRender())
  assert.match(out2, /mystery-x1/)
  assert.match(out2, /手动填写/)
  assert.match(out2, /采用实测值/)
  assert.match(out2, /models\.dev/)
  delete globalThis.window
})

console.log(`\nSUMMARY: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
