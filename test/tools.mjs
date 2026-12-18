/**
 * 工具调用链路：确认 tool-call / tool-call-delta / block-end(tool-call)
 * 正确产出，以及带 tool-result 的第二轮对话能正确回放。
 */
process.env.COMATE_NO_LOAD_LOG = '1'

import { apply, resolveCatalog } from '../lib/index.mjs'

const captured = []
apply({
  llm: {
    registerAdapter: (p, a) => (captured.push(a), () => {}),
    registerConfigurableProviders: () => () => {},
  },
  logger: { info: () => {}, warn: () => {} },
  get: () => undefined,
  tools: { register: () => () => {} },
  systemPrompt: { section: () => () => {} },
  effect: (fn) => fn() ?? (() => {}),
})

const adapter = captured[0]
const catalog = await resolveCatalog()
if (catalog.length === 0) throw new Error('模型目录为空：租户号或登录态不可用')

const idx = Number(process.argv[2] ?? 2)
const model = catalog[idx] ?? catalog[0]

const tools = [
  {
    name: 'get_weather',
    description: '查询指定城市的当前天气',
    parameters: {
      type: 'object',
      properties: { city: { type: 'string', description: '城市名' } },
      required: ['city'],
      additionalProperties: false,
    },
  },
]

async function collect(stream) {
  const out = { text: '', reasoning: '', toolCalls: [], usage: undefined, finish: undefined, chunks: 0 }
  let pending = null
  for await (const chunk of stream) {
    out.chunks += 1
    switch (chunk.type) {
      case 'text-delta':
        out.text += chunk.text
        break
      case 'reasoning-delta':
        out.reasoning += chunk.text
        break
      case 'block-start':
        if (chunk.blockType === 'tool-call') pending = { index: chunk.index, id: '', name: '', args: '' }
        break
      case 'tool-call-delta':
        if (pending) {
          if (chunk.id) pending.id = chunk.id
          if (chunk.name) pending.name = chunk.name
          pending.args += chunk.argumentsDelta ?? ''
        }
        break
      case 'block-end':
        if (chunk.block.type === 'tool-call') {
          out.toolCalls.push({
            id: chunk.block.id,
            name: chunk.block.name,
            arguments: chunk.block.arguments,
          })
          pending = null
        }
        break
      case 'usage':
        out.usage = chunk.usage
        break
      case 'finish':
        out.finish = chunk.reason
        break
      default:
        break
    }
  }
  return out
}

console.log('=== ROUND 1: 期望触发 get_weather ===')
const r1 = await collect(
  adapter.stream({
    provider: 'comate',
    model: model.id,
    system: '你是一个助手。需要天气时必须调用 get_weather 工具。',
    messages: [{ role: 'user', content: [{ type: 'text', text: '北京现在天气怎么样？' }] }],
    tools,
    maxTokens: 400,
    temperature: 0.2,
  }),
)
console.log('model    :', model.name)
console.log('chunks   :', r1.chunks)
console.log('finish   :', JSON.stringify(r1.finish))
console.log('usage    :', JSON.stringify(r1.usage))
console.log('text     :', JSON.stringify(r1.text.slice(0, 100)))
console.log('toolCalls:', JSON.stringify(r1.toolCalls, null, 0))

if (r1.toolCalls.length === 0) {
  console.log('!! 模型没有调用工具（可能是模型选择问题，不代表链路坏）')
  process.exitCode = 2
} else {
  const call = r1.toolCalls[0]
  console.log('')
  console.log('=== ROUND 2: 回放 assistant + tool-result ===')
  const r2 = await collect(
    adapter.stream({
      provider: 'comate',
      model: model.id,
      system: '你是一个助手。',
      messages: [
        { role: 'user', content: [{ type: 'text', text: '北京现在天气怎么样？' }] },
        {
          role: 'assistant',
          source: { kind: 'model', provider: 'comate', model: model.id },
          content: [
            ...(r1.reasoning ? [{ type: 'reasoning', text: r1.reasoning }] : []),
            ...(r1.text ? [{ type: 'text', text: r1.text }] : []),
            { type: 'tool-call', id: call.id, name: call.name, arguments: call.arguments },
          ],
        },
        {
          role: 'tool',
          toolCallId: call.id,
          content: [{ type: 'text', text: '晴，28°C，湿度 40%' }],
        },
      ],
      tools,
      maxTokens: 400,
      temperature: 0.2,
    }),
  )
  console.log('chunks   :', r2.chunks)
  console.log('finish   :', JSON.stringify(r2.finish))
  console.log('usage    :', JSON.stringify(r2.usage))
  console.log('text     :', JSON.stringify(r2.text.slice(0, 200)))
  console.log('')
  if (r2.finish?.kind === 'error') {
    console.error('FAILED:', r2.finish.failure)
    process.exitCode = 1
  } else {
    console.log('OK — 工具调用 + 多轮回放链路可用')
  }
}
