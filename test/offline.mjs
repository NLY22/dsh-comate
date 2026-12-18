/**
 * 对话链路自检：不启动 DSH，直接驱动 adapter。
 *
 * 检查：DPAPI 解出 wps_sid → 打到网关 → SSE 转成 DSH StreamChunk。
 *
 * 用法: node test/offline.mjs [modelIndex]
 */
process.env.COMATE_NO_LOAD_LOG = '1'

import { apply, resolveCatalog, BASE_URL } from '../lib/index.mjs'

const noop = function () {}

const captured = []
const fakeCtx = {
  llm: {
    registerAdapter(providers, adapter) {
      captured.push({ providers, adapter })
      return noop
    },
    registerConfigurableProviders() {
      return noop
    },
  },
  logger: {
    info() {},
    warn() {},
  },
  get() {
    return undefined
  },
  tools: {
    register() {
      return noop
    },
  },
  systemPrompt: {
    section() {
      return noop
    },
  },
  effect(fn) {
    const dispose = fn()
    return function () {
      if (typeof dispose === 'function') dispose()
    }
  },
}

apply(fakeCtx, {})
console.log('[apply] adapters registered =', captured.length)
if (captured.length === 0) throw new Error('apply() 没有注册 adapter')

const adapter = captured[0].adapter
console.log('[providerInfo]', JSON.stringify(adapter.providerInfo('comate')))

const catalog = await resolveCatalog()
if (catalog.length === 0) throw new Error('模型目录为空：租户号或登录态不可用')
const listed = await adapter.listModels('comate')
console.log('[listModels] count =', listed.length)
console.log('   first =', JSON.stringify(listed[0]))

const idx = Number(process.argv[2] || 2)
const model = catalog[idx] || catalog[0]
console.log('[target]', model.name, model.id)
console.log('[baseUrl]', BASE_URL)

const resolved = adapter.resolveModel('comate', model.id)
console.log('[resolveModel]', JSON.stringify(resolved))

const started = Date.now()
const options = {
  provider: 'comate',
  model: model.id,
  system: '你是一个简洁的测试助手。',
  messages: [
    {
      role: 'user',
      content: [{ type: 'text', text: '用一句中文说明你现在运行在哪个模型上。' }],
    },
  ],
  maxTokens: 200,
  temperature: 0.3,
}

let text = ''
let reasoning = ''
let sawFinish = false
let finishReason
let usage
let chunkCount = 0

const prep = await adapter.prepareCall('comate', model.id, undefined)
console.log('[prepareCall] model.name =', prep.model.name)

for await (const chunk of prep.stream(options)) {
  chunkCount += 1
  if (chunk.type === 'text-delta') text += chunk.text
  else if (chunk.type === 'reasoning-delta') reasoning += chunk.text
  else if (chunk.type === 'usage') usage = chunk.usage
  else if (chunk.type === 'finish') {
    sawFinish = true
    finishReason = chunk.reason
  } else if (chunkCount <= 6) {
    console.log('  chunk:', JSON.stringify(chunk).slice(0, 160))
  }
}

const ms = Date.now() - started
console.log('')
console.log('=========== RESULT ===========')
console.log('elapsed      :', ms + 'ms')
console.log('chunks       :', chunkCount)
console.log('text         :', JSON.stringify(text))
console.log('reasoning    :', reasoning ? reasoning.slice(0, 120) : '(none)')
console.log('usage        :', JSON.stringify(usage))
console.log('finishReason :', JSON.stringify(finishReason))
console.log('sawFinish    :', sawFinish)
console.log('==============================')

if (!sawFinish) throw new Error('没有收到 finish chunk')
if (finishReason && finishReason.kind === 'error') {
  console.error('FAILED:', finishReason.failure)
  process.exitCode = 1
} else {
  console.log('OK — 对话链路可用')
}
