// v0.3.0 回归：故障隔离 + 不泄漏 + 重复 apply 不重名
import * as m from 'file:///D:/ASUS/DSH/dsh-comate/lib/index.mjs'

function makeScope(opts = {}) {
  const state = { tools: new Map(), sections: new Map(), adapters: 0, effects: [] }
  const ctx = {
    logger: { info() {}, warn() {} },
    get(name) {
      if (name === 'attachments') return opts.attachments
      return undefined
    },
    effect(fn) {
      const dispose = fn()
      state.effects.push(dispose)
      return dispose
    },
    llm: {
      registerAdapter: () => {
        state.adapters += 1
        return () => {
          state.adapters -= 1
        }
      },
      registerConfigurableProviders: () => () => {},
    },
    tools: {
      register: (t) => {
        if (state.tools.has(t.name)) {
          const e = new Error('ToolCompositionError: duplicate name ' + t.name)
          e.name = 'ToolCompositionError'
          throw e
        }
        state.tools.set(t.name, t)
        return () => state.tools.delete(t.name)
      },
    },
    systemPrompt: {
      section: (s) => {
        state.sections.set(s.name, s)
        return () => state.sections.delete(s.name)
      },
    },
  }
  const disposeAll = () => {
    for (const d of state.effects.reverse()) {
      try {
        d()
      } catch {}
    }
    state.effects.length = 0
  }
  return { ctx, state, disposeAll }
}

const results = []
const check = (label, cond, extra = '') => {
  results.push({ label, ok: !!cond })
  console.log(`${cond ? '✅' : '❌'} ${label}${extra ? '  ' + extra : ''}`)
}

// ── 1. 正常挂载 ──
{
  const { ctx, state, disposeAll } = makeScope({ attachments: undefined })
  m.apply(ctx, {})
  await new Promise((r) => setTimeout(r, 1500))
  check('正常挂载：4 个工具', state.tools.size === 4, `实际 ${state.tools.size}`)
  check('正常挂载：guidance 段落', state.sections.has('plugin:dsh-comate'))
  check('正常挂载：provider 已注册', state.adapters === 1)
  disposeAll()
  check('dispose 后工具全清', state.tools.size === 0, `残留 ${state.tools.size}`)
  check('dispose 后段落全清', state.sections.size === 0)
  check('dispose 后 provider 已注销', state.adapters === 0)
}

// ── 2. 反复 apply / dispose 5 轮，不得重名 ──
{
  const { ctx, state, disposeAll } = makeScope({ attachments: undefined })
  let threw = null
  for (let i = 0; i < 5; i++) {
    try {
      m.apply(ctx, {})
    } catch (e) {
      threw = e.message
    }
    disposeAll()
  }
  check('5 轮 apply/dispose 无异常', threw === null, threw ?? '')
  check('5 轮后无工具残留', state.tools.size === 0, `残留 ${state.tools.size}`)
}

// ── 3. systemPrompt.section 抛错：工具必须被回收，provider 必须活着 ──
{
  const { ctx, state, disposeAll } = makeScope({ attachments: undefined })
  ctx.systemPrompt.section = () => {
    throw new Error('boom: section failed')
  }
  let threw = null
  try {
    m.apply(ctx, {})
  } catch (e) {
    threw = e.message
  }
  check('section 抛错时 apply 不抛', threw === null, threw ?? '')
  check('section 抛错时 provider 仍注册', state.adapters === 1)
  check('section 抛错时工具仍注册', state.tools.size === 4, `实际 ${state.tools.size}`)
  disposeAll()
  check('section 抛错后 dispose 能清干净', state.tools.size === 0 && state.adapters === 0)
}

// ── 4. tools.register 抛错：provider 必须活着，其它工具照常 ──
{
  const { ctx, state, disposeAll } = makeScope({ attachments: undefined })
  ctx.tools.register = () => {
    throw new Error('boom: tools.register failed')
  }
  let threw = null
  try {
    m.apply(ctx, {})
  } catch (e) {
    threw = e.message
  }
  check('tools 抛错时 apply 不抛', threw === null, threw ?? '')
  check('tools 抛错时 provider 仍注册', state.adapters === 1)
  disposeAll()
}

// ── 5. 模拟"旧版泄漏"：预置同名工具，新 apply 应跳过而非失败 ──
{
  const { ctx, state, disposeAll } = makeScope({ attachments: undefined })
  // 先塞一个同名残留（模拟 v0.2.0 泄漏）
  state.tools.set('comate_generate_image', { name: 'comate_generate_image' })
  let threw = null
  try {
    m.apply(ctx, {})
  } catch (e) {
    threw = e.message
  }
  check('存在泄漏残留时 apply 不抛', threw === null, threw ?? '')
  check('存在泄漏残留时 provider 仍注册', state.adapters === 1)
  check('存在泄漏残留时其余 3 个工具仍挂上', state.tools.size === 4, `共 ${state.tools.size} 个`)
  disposeAll()
}

// ── 6. inject 声明完整性 ──
check('inject 含 llm/tools/systemPrompt', JSON.stringify(m.inject) === JSON.stringify(['llm', 'tools', 'systemPrompt']), JSON.stringify(m.inject))

const failed = results.filter((r) => !r.ok)
console.log(`\n===== ${results.length - failed.length}/${results.length} 通过 =====`)
process.exit(failed.length === 0 ? 0 : 1)
