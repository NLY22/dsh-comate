/**
 * 全模型冒烟：目录里每个模型各发一次极短请求，记录 finish / usage / 耗时。
 * 另外抽一个始终思考的模型验证 reasoningEffort 是否被网关接受。
 */
process.env.COMATE_NO_LOAD_LOG = '1'

import { apply, resolveCatalog } from '../lib/index.mjs'

const noop = function () {}
const captured = []

apply({
  llm: {
    registerAdapter(providers, adapter) {
      captured.push(adapter)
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
})

const adapter = captured[0]
const catalog = await resolveCatalog()
if (catalog.length === 0) throw new Error('模型目录为空：租户号或登录态不可用')

async function run(model, extra) {
  const t0 = Date.now()
  let text = ''
  let reasoning = ''
  let finish
  let usage
  let chunks = 0
  const options = Object.assign(
    {
      provider: 'comate',
      model: model.id,
      system: '只回复「可用」两个字，不要任何解释。',
      messages: [{ role: 'user', content: [{ type: 'text', text: '测试' }] }],
      maxTokens: 512,
      temperature: 0.5,
    },
    extra || {},
  )
  for await (const chunk of adapter.stream(options)) {
    chunks += 1
    if (chunk.type === 'text-delta') text += chunk.text
    else if (chunk.type === 'reasoning-delta') reasoning += chunk.text
    else if (chunk.type === 'usage') usage = chunk.usage
    else if (chunk.type === 'finish') finish = chunk.reason
  }
  return { ms: Date.now() - t0, text, reasoning, finish, usage, chunks }
}

const rows = []
for (const model of catalog) {
  const r = await run(model)
  rows.push({
    model: model.name,
    tier: model.tier,
    ratio: model.ratio,
    ms: r.ms,
    finish: r.finish ? r.finish.kind : '(none)',
    err: r.finish && r.finish.failure ? r.finish.failure.code : '',
    inTok: r.usage ? r.usage.inputTokens : '',
    outTok: r.usage ? r.usage.outputTokens : '',
    think: r.reasoning ? r.reasoning.length : 0,
    text: (r.text || '').replace(/\s+/g, ' ').slice(0, 14),
  })
}

console.log('')
console.log('========== ' + catalog.length + ' 模型冒烟 ==========')
for (const r of rows) {
  console.log(
    String(r.model).padEnd(20) +
      ' ' +
      String(r.tier).padEnd(6) +
      ' ' +
      String(r.ratio).padEnd(5) +
      ' ' +
      String(r.ms).padStart(6) +
      'ms  ' +
      String(r.finish).padEnd(11) +
      (r.err ? ' ' + r.err : '') +
      '  in=' +
      r.inTok +
      ' out=' +
      r.outTok +
      ' think=' +
      r.think +
      '  「' +
      r.text +
      '」',
  )
}

const bad = rows.filter(function (r) {
  return r.finish === 'error'
})
console.log('')
console.log('成功 ' + (rows.length - bad.length) + '/' + rows.length)
if (bad.length > 0) process.exitCode = 1

const probe =
  catalog.find(function (m) {
    return m.canDisable === false
  }) || catalog[0]

console.log('')
console.log('========== reasoningEffort 验证（' + probe.name + '）==========')
for (const level of ['off', 'low', 'high']) {
  const r = await run(probe, { reasoningEffort: level })
  console.log(
    'reasoningEffort=' +
      level.padEnd(5) +
      ' → finish=' +
      (r.finish ? r.finish.kind : '(none)') +
      ' thinkChars=' +
      r.reasoning.length +
      ' out=' +
      (r.usage ? r.usage.outputTokens : '') +
      ' 「' +
      (r.text || '').replace(/\s+/g, ' ').slice(0, 12) +
      '」',
  )
}
