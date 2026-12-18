/**
 * dsh-comate — WPS Comate 接入 DeepSeek Harness
 *
 * 三块能力：
 *   1. 对话模型：把 comate.wps.cn/llmproxy 的 OpenAI 兼容网关注册成 DSH provider
 *   2. 生图：comate_generate_image（落盘为 attachment，GUI 内直接显示）
 *   3. 生视频：comate_generate_video / comate_poll_video（异步任务 + 轮询）
 *
 * 鉴权：Comate 用 `Cookie: wps_sid=...`（不是 Bearer）。sid 每次请求前从本机
 * WPS Comate 登录态 `~/.wpscomate/agent/auth/user_auth.json` 经 Windows DPAPI
 * 解密得到，明文不落盘、不写日志，登录态刷新（文件 mtime 变化）自动跟上。
 *
 * ── v0.3.0 变更（重要）────────────────────────────────────────────
 * 修复 v0.2.0 的致命缺陷：`inject` 里漏声明 `systemPrompt`，而代码访问了
 * `ctx.systemPrompt`。Cordis 对未声明的服务在**属性访问时**直接抛错，
 * `?.` 可选链拦不住，于是：
 *   - 3 个工具已注册成功（ctx.tools 在 inject 里）
 *   - 随后访问 ctx.systemPrompt 抛错 → 日志停在 registerAdapter OK
 *   - 那条"登记 disposer"的 ctx.effect 永远没执行 → 工具永久泄漏
 *   - 之后每次启用都撞 `duplicate name comate_generate_image` → 永远失败
 *
 * 本版的防御：
 *   - inject 补齐 systemPrompt；
 *   - 每个能力组（工具 / 提示词 / provider 目录）各自独立 ctx.effect，
 *     组内 try/catch，任何一组失败都不会拖垮 provider，也不会泄漏；
 *   - 工具注册逐个容错：重名只跳过并记日志，让"已泄漏"的旧状态能自愈；
 *   - attachments 走 ctx.get('attachments') 可选访问，缺失时降级为纯 URL。
 */

import { execFile } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import {
  companyIdFromModelId,
  companyIdFromModels,
  resolveCompanyId,
} from './tenant.mjs'

const execFileAsync = promisify(execFile)

const LOAD_LOG = () => join(homedir(), '.dsh', 'comate-load.log')
function loadLog(line) {
  // 测试脚本会把同一份日志写脏，设 COMATE_NO_LOAD_LOG=1 可静音
  if (process.env.COMATE_NO_LOAD_LOG) return
  try {
    appendFileSync(LOAD_LOG(), `${new Date().toISOString()} ${line}\n`, 'utf8')
  } catch {
    /* 日志失败绝不影响插件 */
  }
}

const errText = (error) => (error instanceof Error ? error.message : String(error))

export const name = 'llm-comate'
// 三项都是本 profile 的常驻服务。全部硬依赖，杜绝"属性访问即抛错"。
export const inject = ['llm', 'tools', 'systemPrompt']

const PROVIDER = 'comate'
const DISPLAY_NAME = 'WPS Comate'
const SETTINGS_NS = 'comate'
const BASE_URL = 'https://comate.wps.cn/llmproxy/v1/user'
const CHAT_URL = `${BASE_URL}/chat/completions`
const MODELS_URL = `${BASE_URL}/models`
const IMAGES_URL = `${BASE_URL}/images/generations`
const VIDEOS_URL = `${BASE_URL}/videos`
const CREDITS_URL = `${BASE_URL}/credits`
const CONTEXT_WINDOW = 1_000_000
const DEFAULT_MAX_TOKENS = 16384
const HARD_MAX_TOKENS = 32768
const USER_AGENT = 'WpsComate/1.0 DSH-Plugin/0.3.0'

const BUILD_TAG = 'v0.3.0-fix-inject+media-pro.20261218'

// ─────────────────────────────────────────────────────────────
// 内置快照（2026-12-17 实测网关 /models 的 vendor/model 部分）
//
// 模型 ID 的真实形态是 `{companyId}/{vendor}/{model}//public`。
// 这里**只存 vendor/model**，companyId 运行时由 tenant.mjs 动态解析后拼接，
// 因此同一份快照对任何 WPS 企业账号都成立。
//
// 仅作拉取失败时兜底；正常以实时 /models 为准。
// 已下线：glm-5.2、glm-5.3
// ─────────────────────────────────────────────────────────────
const FALLBACK_SPECS = [
  {
    slug: 'ali/qwen4-max',
    name: 'qwen4-max',
    tier: 'pro',
    ratio: 0.65,
    images: true,
    levels: ['low', 'medium', 'high'],
    canDisable: true,
    defaultThinking: false,
    note: '千问旗舰多模态模型，适用于编程开发、前端设计与复杂智能体任务',
  },
  {
    slug: 'deepseek/deepseek-v4-pro',
    name: 'deepseek-v4-pro',
    tier: 'pro',
    ratio: 0.4,
    images: false,
    levels: ['low', 'medium', 'high'],
    canDisable: true,
    defaultThinking: true,
    note: '深度推理，适合高难任务',
  },
  {
    slug: 'deepseek/deepseek-v4.1-flash',
    name: 'deepseek-v4.1-flash',
    tier: 'pro',
    ratio: 0.12,
    images: true,
    levels: ['low', 'medium', 'high'],
    canDisable: true,
    defaultThinking: true,
    note: '原生多模态，推理性能全面提升',
  },
  {
    slug: 'minimax/MiniMax-M3',
    name: 'MiniMax-M3',
    tier: 'pro',
    ratio: 0.2,
    images: true,
    levels: ['low', 'medium', 'high'],
    canDisable: true,
    defaultThinking: true,
    note: '擅长办公与长文处理',
  },
  {
    slug: 'xiaomi/mimo-v2.6-flash',
    name: 'mimo-v2.6-flash',
    tier: 'flash',
    ratio: 0.04,
    images: true,
    levels: ['low', 'medium', 'high'],
    canDisable: true,
    defaultThinking: false,
    note: '小米高性价比模型，兼顾推理性能与速度',
  },
  {
    slug: 'xiaomi/mimo-v2.6-pro',
    name: 'mimo-v2.6-pro',
    tier: 'pro',
    ratio: 0.1,
    images: true,
    levels: ['low', 'medium', 'high'],
    canDisable: true,
    defaultThinking: false,
    note: '小米旗舰推理模型，擅长复杂任务与编程',
  },
  {
    slug: 'zhipu/glm-5.3-flash',
    name: 'glm-5.3-flash',
    tier: 'pro',
    ratio: 0.11,
    images: true,
    levels: ['low', 'high'],
    canDisable: false,
    defaultThinking: true,
    note: '原生多模态，擅长日常办公（始终思考）',
  },
  {
    slug: 'zhipu/glm-5.4',
    name: 'glm-5.4',
    tier: 'max',
    ratio: 0.75,
    images: true,
    levels: ['low', 'medium', 'high'],
    canDisable: false,
    defaultThinking: true,
    note: '智谱旗舰模型，视觉与代码能力更强（始终思考）',
  },
]

/**
 * 用给定租户号把快照展开成真实模型列表。
 * @param {string} companyId
 */
export function fallbackModels(companyId) {
  if (!companyId) return []
  return FALLBACK_SPECS.map(({ slug, ...rest }) => ({
    id: `${companyId}/${slug}//public`,
    ...rest,
  }))
}

// ─────────────────────────────────────────────────────────────
// 实时模型目录
// ─────────────────────────────────────────────────────────────
const CATALOG_TTL_MS = 5 * 60 * 1000
const CATALOG_FILE = () => join(homedir(), '.dsh', 'comate-models.json')

/** @type {{ models: any[], at: number } | null} */
let catalogCache = null
let catalogInflight = null

const MODEL_BY_ID = new Map()

function models() {
  return catalogCache?.models ?? []
}

/** 当前已知的租户号（未解析出来时为 null）。 */
let companyId = null

/** 配置里写死的租户号，优先于自动发现。 */
let configuredCompanyId = null
let userAgentTag = USER_AGENT

/**
 * 解析（或复用）租户号，并把磁盘缓存里的模型当作兜底。
 * 单独导出便于测试与诊断。
 */
export async function ensureCompanyId({ force = false } = {}) {
  const id = await resolveCompanyId({
    getSid: () => resolveSid(),
    configured: configuredCompanyId,
    getCachedModels: readDiskCatalog,
    userAgent: userAgentTag,
    log: loadLog,
    force,
  })
  companyId = id
  return id
}

export function currentCompanyId() {
  return companyId
}

function normalizeModel(item) {
  const types = Array.isArray(item.llm_types) ? item.llm_types : []
  const levels = Array.isArray(item.thinking_levels) ? item.thinking_levels.filter(Boolean) : []
  return {
    id: item.name,
    name: item.display_name ?? item.name,
    tier: item.model_tier ?? 'pro',
    ratio: typeof item.consume_ratio === 'number' ? item.consume_ratio : 0,
    images: types.includes('llm-multimodal'),
    levels,
    canDisable: item.thinking_can_disable === true,
    defaultThinking: item.default_thinking_enabled === true,
    note: item.description ?? '',
  }
}

async function fetchRemoteCatalog(signal) {
  const sid = await resolveSid()
  const response = await fetch(MODELS_URL, {
    headers: { accept: 'application/json', cookie: `wps_sid=${sid}`, 'user-agent': USER_AGENT },
    signal,
  })
  if (!response.ok) throw new Error(`GET /models HTTP ${response.status}`)
  const payload = await response.json()
  const items = payload?.data?.items
  if (!Array.isArray(items) || items.length === 0) throw new Error('GET /models 返回空目录')
  return items.map(normalizeModel).filter((m) => typeof m.id === 'string' && m.id.length > 0)
}

async function readDiskCatalog() {
  try {
    const raw = await readFile(CATALOG_FILE(), 'utf8')
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed?.models) && parsed.models.length > 0) return parsed.models
  } catch {
    /* 没有磁盘缓存 */
  }
  return null
}

function rebuildIndex(list) {
  MODEL_BY_ID.clear()
  for (const m of list) MODEL_BY_ID.set(m.id, m)
}

export async function resolveCatalog(force = false) {
  const now = Date.now()
  if (!force && catalogCache && now - catalogCache.at < CATALOG_TTL_MS) return catalogCache.models
  if (catalogInflight) return catalogInflight

  catalogInflight = (async () => {
    let list = null
    let source = 'live'
    try {
      list = await fetchRemoteCatalog(AbortSignal.timeout(15000))
    } catch (error) {
      loadLog(`目录拉取失败，转磁盘/快照：${errText(error)}`)
      list = await readDiskCatalog()
      source = list ? 'disk' : 'fallback'
      if (!list) {
        // 兜底也要真实 ID：先尽力拿到租户号再拼接
        const id = companyId ?? companyIdFromModels(catalogCache?.models) ?? null
        list = id ? fallbackModels(id) : []
      }
    }
    if (source === 'live') {
      try {
        await writeFile(CATALOG_FILE(), JSON.stringify({ at: Date.now(), models: list }, null, 2), 'utf8')
      } catch {
        /* 落盘失败不影响运行 */
      }
    }
    catalogCache = { models: list, at: Date.now() }
    companyId = companyIdFromModels(list) ?? companyId
    rebuildIndex(list)
    loadLog(`目录就绪 source=${source} models=${list.length}`)
    return list
  })()

  try {
    return await catalogInflight
  } finally {
    catalogInflight = null
  }
}

// ─────────────────────────────────────────────────────────────
// 思考档位
// ─────────────────────────────────────────────────────────────
const ALL_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const LEVEL_LABELS = {
  off: ['关', '不思考，最省 token'],
  minimal: ['极低', '最小推理量'],
  low: ['低', '轻量推理，更省 token'],
  medium: ['中', '平衡推理'],
  high: ['高', '深度推理'],
  xhigh: ['很高', '更高推理预算'],
  max: ['最高', '推理预算拉满'],
}

function effortIdsFor(meta) {
  if (!meta) return ['low', 'high']
  const declared = Array.isArray(meta.levels) && meta.levels.length > 0 ? meta.levels : ALL_LEVELS
  const ids = declared.filter((id) => LEVEL_LABELS[id] !== undefined)
  const list =
    meta.canDisable === false ? ids.filter((id) => id !== 'off' && id !== 'minimal') : ids
  return list.length > 0 ? list : ['low', 'high']
}

function defaultEffortFor(meta) {
  const ids = effortIdsFor(meta)
  if (meta?.canDisable === false) return ids.includes('high') ? 'high' : ids[ids.length - 1]
  if (meta?.defaultThinking) return ids.includes('high') ? 'high' : ids[ids.length - 1]
  return ids[0] ?? 'low'
}

function buildEfforts(meta) {
  return effortIdsFor(meta).map((id) => ({
    id,
    name: LEVEL_LABELS[id][0],
    description: LEVEL_LABELS[id][1],
  }))
}

// ─────────────────────────────────────────────────────────────
// wps_sid 解析
// ─────────────────────────────────────────────────────────────
const AUTH_FILE = () => join(homedir(), '.wpscomate', 'agent', 'auth', 'user_auth.json')
const SID_FILE = () => join(homedir(), '.dsh', 'comate.json')

const DPAPI_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$path = $env:COMATE_AUTH_PATH
if (-not $path) { Write-Error 'COMATE_AUTH_PATH missing'; exit 3 }
$raw = Get-Content -LiteralPath $path -Raw -Encoding UTF8
$j = $raw | ConvertFrom-Json
$tok = $j.token
if (-not $tok) { Write-Error 'no token field'; exit 2 }
$b = [Convert]::FromBase64String($tok)
if ($b.Length -lt 32 -or $b[0] -ne 1) { [Console]::Out.Write([string]$tok); exit 0 }
$p = [System.Security.Cryptography.ProtectedData]::Unprotect($b, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::Out.Write([Text.Encoding]::UTF8.GetString($p))
`

/** @type {{ sid: string, mtimeMs: number, at: number } | null} */
let sidCache = null
const SID_TTL_MS = 5 * 60 * 1000

async function decryptWpsSid(path) {
  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', DPAPI_SCRIPT],
    {
      windowsHide: true,
      timeout: 20000,
      maxBuffer: 1024 * 1024,
      env: { ...process.env, COMATE_AUTH_PATH: path },
    },
  )
  const sid = String(stdout).trim()
  if (!sid) throw new Error('DPAPI 解密结果为空')
  return sid
}

export async function resolveSid(force = false) {
  const fromEnv = process.env.COMATE_SID?.trim()
  if (fromEnv) return fromEnv

  try {
    const raw = await readFile(SID_FILE(), 'utf8')
    const parsed = JSON.parse(raw)
    if (typeof parsed?.sid === 'string' && parsed.sid.trim()) return parsed.sid.trim()
  } catch {
    /* 没有手动配置，继续 */
  }

  const authPath = AUTH_FILE()
  let mtimeMs = 0
  try {
    mtimeMs = (await stat(authPath)).mtimeMs
  } catch {
    throw new Error(
      `找不到 WPS Comate 登录态：${authPath}。请先在 WPS Comate 里登录，` +
        `或在 ${SID_FILE()} 写入 {"sid":"..."}。`,
    )
  }

  const now = Date.now()
  if (!force && sidCache && sidCache.mtimeMs === mtimeMs && now - sidCache.at < SID_TTL_MS) {
    return sidCache.sid
  }
  const sid = await decryptWpsSid(authPath)
  sidCache = { sid, mtimeMs, at: now }
  return sid
}

export function invalidateSid() {
  sidCache = null
}

// ─────────────────────────────────────────────────────────────
// DSH 消息 → OpenAI Chat wire 格式
// ─────────────────────────────────────────────────────────────
function dshHome() {
  const configured = process.env.DSH_HOME?.trim()
  return configured || join(homedir(), '.dsh')
}

async function imageToWireUrl(ref) {
  const attachment = ref ?? {}
  const id = typeof attachment.attachmentId === 'string' ? attachment.attachmentId : ''
  const sha = id.startsWith('sha256:') ? id.slice(7) : id
  if (!/^[0-9a-f]{64}$/.test(sha)) return null
  const path = join(dshHome(), 'attachments', 'v1', 'objects', sha.slice(0, 2), sha)
  try {
    const buf = await readFile(path)
    const mime =
      typeof attachment.mediaType === 'string' && attachment.mediaType.length > 0
        ? attachment.mediaType
        : 'image/png'
    return `data:${mime};base64,${buf.toString('base64')}`
  } catch {
    return null
  }
}

function parseArguments(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return ''
  try {
    const parsed = JSON.parse(raw)
    return JSON.stringify(parsed ?? {})
  } catch {
    return raw
  }
}

function flattenText(message) {
  return message.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('')
}

function messageToolCallId(message) {
  if (typeof message.toolCallId === 'string' && message.toolCallId.length > 0) return message.toolCallId
  const source = message.source
  if (source?.kind === 'tool' && typeof source.callId === 'string' && source.callId.length > 0) {
    return source.callId
  }
  return undefined
}

async function toWireMessages(options) {
  const wire = []

  if (typeof options.system === 'string' && options.system.length > 0) {
    wire.push({ role: 'system', content: options.system })
  }

  for (const message of options.messages) {
    if (message.role === 'system') {
      const text = flattenText(message)
      if (text.length > 0) wire.push({ role: 'system', content: text })
      continue
    }

    if (message.role === 'assistant') {
      let text = ''
      const toolCalls = []
      for (const block of message.content) {
        if (block.type === 'text') text += block.text
        else if (block.type === 'tool-call') {
          toolCalls.push({
            id: block.id,
            type: 'function',
            function: { name: block.name, arguments: parseArguments(block.arguments) },
          })
        }
      }
      if (text.length === 0 && toolCalls.length === 0) continue
      const entry = { role: 'assistant', content: text.length > 0 ? text : null }
      if (toolCalls.length > 0) entry.tool_calls = toolCalls
      wire.push(entry)
      continue
    }

    const results = message.content.filter((block) => block.type === 'tool-result')
    if (results.length === 0) {
      const toolCallId = messageToolCallId(message)
      if (toolCallId !== undefined) {
        const text = flattenText(message) || '(no output)'
        wire.push({ role: 'tool', tool_call_id: toolCallId, content: text })
        continue
      }
    }

    const parts = []
    for (const block of message.content) {
      if (block.type === 'text') {
        if (block.text.length > 0) parts.push({ type: 'text', text: block.text })
      } else if (block.type === 'image') {
        const url = block.offloaded === true ? null : await imageToWireUrl(block.attachment)
        parts.push(
          url ? { type: 'image_url', image_url: { url } } : { type: 'text', text: '[image omitted]' },
        )
      }
    }
    if (parts.length > 0) {
      const onlyText = parts.every((p) => p.type === 'text')
      wire.push({ role: 'user', content: onlyText ? parts.map((p) => p.text).join('') : parts })
    } else if (results.length === 0) {
      wire.push({ role: 'user', content: '' })
    }

    for (const result of results) {
      const text = flattenText({ content: result.content }) || '(no output)'
      wire.push({ role: 'tool', tool_call_id: result.toolCallId, content: text })
    }
  }

  return wire
}

function toWireTools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return undefined
  return tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters ?? { type: 'object', properties: {} },
    },
  }))
}

// ─────────────────────────────────────────────────────────────
// Adapter（对话）
// ─────────────────────────────────────────────────────────────
class ComateAdapter {
  constructor(enabledIds = null) {
    this.enabledIds = enabledIds
  }

  #visible() {
    const all = models()
    if (!this.enabledIds) return all
    const filtered = all.filter((m) => this.enabledIds.has(m.id) || this.enabledIds.has(m.name))
    return filtered.length > 0 ? filtered : all
  }

  providerInfo(provider) {
    return { id: provider, name: DISPLAY_NAME }
  }

  providerRetryPolicy() {
    return undefined
  }

  imageRequestPricing() {
    return undefined
  }

  imageRequestTarget(_provider, _model, image) {
    return { width: image.width, height: image.height, maxBytes: image.bytes }
  }

  async listModels(provider) {
    try {
      await resolveCatalog()
    } catch {
      /* 用现有目录 */
    }
    return this.#visible().map((m) => ({
      provider,
      id: m.id,
      name: m.name,
      description: m.note || undefined,
      inputModalities: m.images ? ['text', 'image'] : ['text'],
    }))
  }

  resolveModel(provider, model) {
    const meta = MODEL_BY_ID.get(model)
    const resolved = {
      provider,
      id: model,
      name: meta?.name ?? model,
      inputModalities: meta?.images ? ['text', 'image'] : ['text'],
      context: { contextWindow: CONTEXT_WINDOW },
      defaultMaxTokens: DEFAULT_MAX_TOKENS,
    }
    if (meta) {
      resolved.reasoning = {
        efforts: buildEfforts(meta),
        defaultEffort: defaultEffortFor(meta),
      }
    }
    return resolved
  }

  async prepareCall(provider, model, _signal) {
    return {
      model: this.resolveModel(provider, model),
      stream: (options) => this.stream(options),
    }
  }

  async *stream(options) {
    const signal = options.signal
    const modelId = options.model
    const meta = MODEL_BY_ID.get(modelId)

    let sid
    try {
      sid = await resolveSid()
    } catch (error) {
      yield finishError(errText(error), 'MISSING_CREDENTIAL')
      return
    }

    const messages = await toWireMessages(options)
    const requestedMax = Number.isFinite(options.maxTokens) ? options.maxTokens : DEFAULT_MAX_TOKENS
    const body = {
      model: modelId,
      messages,
      stream: true,
      max_tokens: Math.min(Math.max(1, requestedMax), HARD_MAX_TOKENS),
      temperature: Number.isFinite(options.temperature) ? options.temperature : 1,
    }
    body.stream_options = { include_usage: true }

    const wireTools = toWireTools(options.tools)
    if (wireTools) body.tools = wireTools

    if (meta) {
      const requested =
        typeof options.reasoningEffort === 'string' ? options.reasoningEffort : undefined
      const allowed = effortIdsFor(meta)
      const level = requested && allowed.includes(requested) ? requested : defaultEffortFor(meta)
      body.reasoning_effort = level
      if (level === 'off' || level === 'none') body.enable_thinking = false
    }

    let response
    try {
      response = await fetch(CHAT_URL, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'text/event-stream',
          cookie: `wps_sid=${sid}`,
          'user-agent': USER_AGENT,
        },
        body: JSON.stringify(body),
        signal,
      })
    } catch (error) {
      if (signal?.aborted) {
        yield abortFinish()
        return
      }
      yield finishError(`请求 Comate 网关失败：${errText(error)}`, 'TRANSPORT')
      return
    }

    if (!response.ok) {
      let detail = ''
      try {
        detail = (await response.text()).slice(0, 400)
      } catch {
        /* ignore */
      }
      const code =
        response.status === 401 || response.status === 403
          ? 'AUTH'
          : response.status === 429
            ? 'RATE_LIMIT'
            : response.status >= 500
              ? 'SERVER'
              : 'INVALID_REQUEST'
      yield finishError(`Comate 网关 HTTP ${response.status}${detail ? `：${detail}` : ''}`, code)
      return
    }

    if (!response.body) {
      yield finishError('Comate 网关未返回流式响应体', 'TRANSPORT')
      return
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''

    let nextIndex = 0
    let reasoningIndex = -1
    let textIndex = -1
    let reasoningOpen = false
    let textOpen = false
    const toolBlocks = new Map()
    let usage
    let finishReason = 'stop'
    let sawAny = false
    let reasoningText = ''
    let textText = ''

    const ensureReasoning = () => {
      if (reasoningIndex < 0) reasoningIndex = nextIndex++
      if (!reasoningOpen) {
        reasoningOpen = true
        return { type: 'block-start', index: reasoningIndex, blockType: 'reasoning' }
      }
      return null
    }
    const ensureText = () => {
      if (textIndex < 0) textIndex = nextIndex++
      if (!textOpen) {
        textOpen = true
        return { type: 'block-start', index: textIndex, blockType: 'text' }
      }
      return null
    }

    const pending = []
    const queue = (chunk) => {
      if (chunk) pending.push(chunk)
    }

    try {
      outer: for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })

        let nl
        while ((nl = buffer.indexOf('\n')) >= 0) {
          const rawLine = buffer.slice(0, nl).replace(/\r$/, '')
          buffer = buffer.slice(nl + 1)
          if (!rawLine.startsWith('data:')) continue
          const data = rawLine.slice(5).trim()
          if (data === '[DONE]') break outer
          if (!data) continue

          let event
          try {
            event = JSON.parse(data)
          } catch {
            continue
          }

          // 网关用 HTTP 200 + SSE error 信封报错，必须拦截
          if (event.error) {
            const err = event.error
            const message = typeof err?.message === 'string' ? err.message : JSON.stringify(err)
            const apiCode = typeof err?.code === 'string' ? err.code : ''
            const code =
              apiCode === 'ModelParamsError'
                ? 'INVALID_REQUEST'
                : /not.?login|unauthor/i.test(message)
                  ? 'AUTH'
                  : /rate.?limit|too many/i.test(message)
                    ? 'RATE_LIMIT'
                    : 'PROVIDER_ERROR'
            if (pending.length > 0) {
              for (const chunk of pending) yield chunk
              pending.length = 0
            }
            yield finishError(`Comate 网关拒绝请求（${apiCode || 'error'}）：${message}`, code)
            return
          }

          sawAny = true

          if (event.usage) usage = event.usage

          const choice = event.choices?.[0]
          if (!choice) continue
          const delta = choice.delta ?? {}

          const reasoning = delta.reasoning_content ?? delta.reasoning
          if (typeof reasoning === 'string' && reasoning.length > 0) {
            queue(ensureReasoning())
            reasoningText += reasoning
            pending.push({ type: 'reasoning-delta', index: reasoningIndex, text: reasoning })
          }

          if (typeof delta.content === 'string' && delta.content.length > 0) {
            queue(ensureText())
            textText += delta.content
            pending.push({ type: 'text-delta', index: textIndex, text: delta.content })
          }

          if (Array.isArray(delta.tool_calls)) {
            for (const call of delta.tool_calls) {
              const upstream = call.index ?? 0
              let state = toolBlocks.get(upstream)
              if (!state) {
                state = { index: nextIndex++, id: '', name: '', args: '', opened: false }
                toolBlocks.set(upstream, state)
              }
              if (call.id) state.id = call.id
              if (call.function?.name) state.name = call.function.name
              const argsDelta = call.function?.arguments ?? ''
              if (argsDelta) state.args += argsDelta

              if (!state.opened) {
                state.opened = true
                pending.push({ type: 'block-start', index: state.index, blockType: 'tool-call' })
              }
              pending.push({
                type: 'tool-call-delta',
                index: state.index,
                id: state.id,
                ...(state.name ? { name: state.name } : {}),
                argumentsDelta: argsDelta,
              })
            }
          }

          if (choice.finish_reason) finishReason = choice.finish_reason
        }

        if (pending.length > 0) {
          for (const chunk of pending) yield chunk
          pending.length = 0
        }
      }
    } catch (error) {
      if (signal?.aborted) {
        yield abortFinish()
        return
      }
      yield finishError(`读取 Comate 流失败：${errText(error)}`, 'TRANSPORT')
      return
    } finally {
      try {
        await reader.cancel()
      } catch {
        /* ignore */
      }
    }

    if (pending.length > 0) {
      for (const chunk of pending) yield chunk
    }

    if (reasoningOpen) {
      yield {
        type: 'block-end',
        index: reasoningIndex,
        block: { type: 'reasoning', text: reasoningText },
      }
    }
    if (textOpen) {
      yield { type: 'block-end', index: textIndex, block: { type: 'text', text: textText } }
    }
    for (const state of toolBlocks.values()) {
      yield {
        type: 'block-end',
        index: state.index,
        block: {
          type: 'tool-call',
          id: state.id || `call_${state.index}`,
          name: state.name || 'unknown',
          arguments: state.args || '',
        },
      }
    }

    if (usage) {
      yield {
        type: 'usage',
        usage: {
          inputTokens: usage.prompt_tokens ?? 0,
          outputTokens: usage.completion_tokens ?? 0,
          totalTokens:
            usage.total_tokens ?? (usage.prompt_tokens ?? 0) + (usage.completion_tokens ?? 0),
        },
      }
    }

    if (!sawAny) {
      yield finishError('Comate 网关返回空流', 'EMPTY_RESPONSE')
      return
    }

    if (finishReason === 'stop' && textText.length === 0 && toolBlocks.size === 0) {
      const hint =
        reasoningText.length > 0
          ? `（推理已产生 ${reasoningText.length} 字，被 max_tokens 截断）`
          : ''
      yield finishError(`Comate 返回了空内容${hint}：请调大 maxTokens 或关闭思考档位`, 'EMPTY_RESPONSE')
      return
    }

    if (finishReason === 'tool_calls') {
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    } else if (finishReason === 'length') {
      yield { type: 'finish', reason: { kind: 'max-tokens' } }
    } else {
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
}

function finishError(message, code) {
  return { type: 'finish', reason: { kind: 'error', failure: { message, code } } }
}

function abortFinish() {
  return {
    type: 'finish',
    reason: { kind: 'aborted', failure: { message: '请求被取消', code: 'ABORTED' } },
  }
}

// ─────────────────────────────────────────────────────────────
// 媒体端点
// ─────────────────────────────────────────────────────────────
async function mediaRequest(url, { method = 'GET', body, signal } = {}) {
  const sid = await resolveSid()
  const headers = {
    accept: 'application/json',
    cookie: `wps_sid=${sid}`,
    'user-agent': USER_AGENT,
  }
  if (body !== undefined) headers['content-type'] = 'application/json'
  const response = await fetch(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  })
  const text = await response.text()
  let json
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  return { ok: response.ok, status: response.status, json, text }
}

function mediaError(result) {
  const code = result.json?.code ?? result.json?.error?.code
  const message =
    result.json?.msg ??
    result.json?.data ??
    result.json?.error?.message ??
    result.text?.slice(0, 300) ??
    `HTTP ${result.status}`
  if (code === 'MULTIMODAL_TOKEN_QUOTA_EXCEEDED') {
    return `Comate 额度/模型不可用（${code}）：${message}`
  }
  return `Comate ${code ? `(${code}) ` : ''}HTTP ${result.status}：${message}`
}

export async function generateImage({ prompt, size, signal }) {
  const trimmed = typeof prompt === 'string' ? prompt.trim() : ''
  if (trimmed.length === 0) throw new Error('prompt 不能为空')
  const body = { prompt: trimmed, n: 1 }
  if (typeof size === 'string' && /^(\d+x\d+|\d+K)$/i.test(size.trim())) body.size = size.trim()
  const result = await mediaRequest(IMAGES_URL, { method: 'POST', body, signal })
  const url = result.json?.data?.[0]?.url
  if (!url) throw new Error(mediaError(result))
  return {
    url,
    revisedPrompt: result.json?.data?.[0]?.revised_prompt,
    credits: result.json?.usage?.credits,
    created: result.json?.created,
  }
}

export async function createVideo({ prompt, size, seconds, signal }) {
  const trimmed = typeof prompt === 'string' ? prompt.trim() : ''
  if (trimmed.length === 0) throw new Error('prompt 不能为空')
  const body = { prompt: trimmed, size: size || '720p', seconds: seconds || '5' }
  const result = await mediaRequest(VIDEOS_URL, { method: 'POST', body, signal })
  const id = result.json?.id
  if (!id) throw new Error(mediaError(result))
  return { id, model: result.json?.model, status: result.json?.status }
}

export async function pollVideo(id, { signal } = {}) {
  const encoded = encodeURIComponent(id)
  const result = await mediaRequest(`${VIDEOS_URL}/${encoded}`, { signal })
  // 网关对不存在的任务返回 404 + 合法 JSON 信封，要看状态码
  if (!result.ok || !result.json) throw new Error(mediaError(result))
  const data = result.json
  const out = {
    id: data.id ?? id,
    status: data.status,
    progress: data.progress,
    model: data.model,
    seconds: data.seconds,
    size: data.size,
    credits: data.usage?.credits,
  }
  if (out.status === 'completed') {
    const content = await mediaRequest(`${VIDEOS_URL}/${encoded}/content`, { signal })
    if (content.ok && content.json?.url) out.url = content.json.url
  }
  return out
}

const RUNNING = new Set(['queued', 'in_progress', 'pending', 'running'])

/**
 * 轮询到结束或超时。
 *
 * 单次查询失败（网络抖动、瞬时 5xx）不能中断整个等待 —— 视频任务在服务端
 * 照常推进，客户端只要继续问就行。因此这里容忍连续失败，只有超时才放弃。
 */
export async function waitVideo(
  id,
  { signal, maxWaitMs = 240_000, intervalMs = 8_000, maxConsecutiveErrors = 5 } = {},
) {
  const deadline = Date.now() + maxWaitMs

  let last = null
  let errors = 0
  let lastError = null

  for (;;) {
    if (signal?.aborted) throw new Error('已取消')

    try {
      last = await pollVideo(id, { signal })
      errors = 0
      lastError = null
    } catch (error) {
      // 任务不存在是确定性错误，重试没意义
      if (/TaskIdNotFound/.test(errText(error))) throw error
      errors += 1
      lastError = errText(error)
      if (errors >= maxConsecutiveErrors) {
        throw new Error(`连续 ${errors} 次查询失败：${lastError}（任务可能仍在生成，可稍后用 comate_poll_video 重试）`)
      }
      // 抖动时缩短间隔快速重试，别把预算浪费在等长 sleep 上
      if (Date.now() >= deadline) break
      await new Promise((r) => setTimeout(r, Math.min(intervalMs, 3_000)))
      continue
    }

    if (!RUNNING.has(last.status)) return last
    if (Date.now() >= deadline) break
    await new Promise((r) => setTimeout(r, intervalMs))
  }

  if (last && RUNNING.has(last.status)) {
    return {
      ...last,
      timedOut: true,
      note: `等待 ${Math.round(maxWaitMs / 1000)}s 未完成，可继续用 comate_poll_video 查询`,
    }
  }

  return {
    id,
    status: 'unknown',
    timedOut: true,
    note: `等待期间网络持续异常（${lastError ?? '未知'}），任务可能仍在生成，可稍后用 comate_poll_video 查询`,
  }
}

export async function readCredits({ signal } = {}) {
  // 两个请求各自容错：任一失败都别把整个查询拖垮
  const [credits, catalog] = await Promise.all([
    mediaRequest(CREDITS_URL, { signal }).catch(() => null),
    mediaRequest(MODELS_URL, { signal }).catch(() => null),
  ])
  if (!credits && !catalog) throw new Error('无法连接 Comate 网关（/credits 与 /models 均失败）')
  const periods = catalog?.json?.data?.credits_usage?.periods
  const out = {
    mode: credits?.json?.data?.mode,
    decision: credits?.json?.data?.decision,
  }
  if (Array.isArray(periods)) {
    out.usage = periods.map((p) => ({
      period: p.period_label ?? p.period_type,
      used: p.credits_used,
      limit: p.credits_limit === -1 ? 'unlimited' : p.credits_limit,
      rest: p.credits_rest === -1 ? 'unlimited' : p.credits_rest,
    }))
  }
  return out
}

// ─────────────────────────────────────────────────────────────
// 图片落盘为 attachment（GUI 内可直接显示）
// ─────────────────────────────────────────────────────────────
const MIME_BY_EXT = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
}

/**
 * 下载生成的图片并交给 DSH attachments 持久化。
 * 失败不致命：返回 null，调用方降级为只给 URL。
 */
async function persistImage(attachments, url, signal) {
  if (!attachments || typeof attachments.saveImage !== 'function') return null
  try {
    const res = await fetch(url, { signal: signal ?? AbortSignal.timeout(30_000) })
    if (!res.ok) return null
    const data = new Uint8Array(await res.arrayBuffer())
    const ext = (url.split('?')[0].match(/\.([a-z0-9]+)$/i)?.[1] ?? 'jpg').toLowerCase()
    const mediaType = MIME_BY_EXT[ext] ?? 'image/jpeg'
    const ref = await attachments.saveImage({ data, mediaType, name: `comate-${Date.now()}.${ext}` })
    return ref ?? null
  } catch (error) {
    loadLog(`图片落盘失败（降级为 URL）：${errText(error)}`)
    return null
  }
}

// ─────────────────────────────────────────────────────────────
// 工具定义
// ─────────────────────────────────────────────────────────────
const textBlock = (value) => ({ type: 'text', text: JSON.stringify(value, null, 2) })

/** 优先渲染成图片块，让 GUI 直接显示；没有 attachment 就退回文本。 */
function renderImage(_args, value) {
  const blocks = []
  const ref = value?.attachment
  if (ref && typeof ref === 'object' && typeof ref.attachmentId === 'string') {
    blocks.push({ type: 'image', attachment: ref })
  }
  blocks.push({
    type: 'text',
    text: JSON.stringify(
      {
        ...(value?.url ? { url: value.url } : {}),
        ...(value?.revisedPrompt ? { revisedPrompt: value.revisedPrompt } : {}),
        ...(typeof value?.credits === 'number' ? { credits: value.credits } : {}),
        ...(value?.note ? { note: value.note } : {}),
      },
      null,
      2,
    ),
  })
  return blocks
}

export function imageTool(attachments) {
  return {
    name: 'comate_generate_image',
    description:
      '用 WPS Comate 生成一张图片。成功时图片会作为附件保存在会话里并直接显示；同时返回一份临时 URL（约 24 小时过期）。' +
      '只做文生图，不支持传入参考图。',
    parameters: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: '图片描述。写清主体、风格、构图、光线、色调；中英文都可以。',
        },
        size: {
          type: 'string',
          description: '输出尺寸，形如 1024x1024、768x1344，或 1K、2K 档位。省略由网关决定。',
        },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
    output: { schema: {}, render: renderImage },
    timeoutMs: 180_000,
    async execute(args, exec) {
      const a = args ?? {}
      const signal = exec?.signal
      const r = await generateImage({ prompt: a.prompt, size: a.size, signal })
      const ref = await persistImage(attachments, r.url, signal)
      const out = {
        url: r.url,
        ...(r.revisedPrompt ? { revisedPrompt: r.revisedPrompt } : {}),
        ...(typeof r.credits === 'number' ? { credits: r.credits } : {}),
        note: 'URL 约 24 小时过期',
      }
      if (ref) out.attachment = ref
      return out
    },
  }
}

export function videoTool() {
  return {
    name: 'comate_generate_video',
    description:
      '用 WPS Comate 生成视频（异步任务）。创建后立即返回 taskId；' +
      'wait=true 时会阻塞轮询到完成并直接给视频地址（一般 1~4 分钟），wait=false 则需自行调 comate_poll_video。' +
      '默认 720p / 5 秒。',
    parameters: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: '视频内容描述。写清主体、动作、镜头运动、场景、光线、风格。',
        },
        size: {
          type: 'string',
          enum: ['480p', '720p'],
          description: '分辨率。当前模型仅支持 480p 与 720p。',
        },
        seconds: { type: 'string', enum: ['5', '10'], description: '时长（秒）。' },
        wait: {
          type: 'boolean',
          description: 'true 表示一直等到生成完成（最多约 4 分钟）并返回视频地址；默认 false 立即返回 taskId。',
        },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
    output: { schema: {}, render: (_args, value) => [textBlock(value)] },
    timeoutMs: 300_000,
    async execute(args, exec) {
      const a = args ?? {}
      const signal = exec?.signal
      const created = await createVideo({
        prompt: a.prompt,
        size: a.size,
        seconds: a.seconds,
        signal,
      })
      if (a.wait === true) {
        const done = await waitVideo(created.id, { signal, maxWaitMs: 240_000 })
        return {
          taskId: created.id,
          model: created.model,
          status: done.status,
          ...(done.url ? { url: done.url } : {}),
          ...(done.size ? { size: done.size } : {}),
          ...(done.seconds ? { seconds: done.seconds } : {}),
          ...(typeof done.credits === 'number' ? { credits: done.credits } : {}),
          ...(done.timedOut ? { timedOut: true, note: done.note } : {}),
        }
      }
      return {
        taskId: created.id,
        model: created.model,
        status: created.status,
        next: '调用 comate_poll_video（taskId 传这个 id）查询；或下次直接用 wait=true',
      }
    },
  }
}

export function pollVideoTool() {
  return {
    name: 'comate_poll_video',
    description:
      '查询一个 Comate 视频任务的状态；status=completed 时一并返回视频地址。任务一般 1~4 分钟完成。',
    parameters: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'comate_generate_video 返回的任务 id。' },
      },
      required: ['taskId'],
      additionalProperties: false,
    },
    output: { schema: {}, render: (_args, value) => [textBlock(value)] },
    timeoutMs: 60_000,
    async execute(args, exec) {
      const id = typeof args?.taskId === 'string' ? args.taskId.trim() : ''
      if (id.length === 0) throw new Error('taskId 不能为空')
      return await pollVideo(id, { signal: exec?.signal })
    },
  }
}

export function creditsTool() {
  return {
    name: 'comate_credits',
    description: '查询本机 WPS Comate 账号当前的 credits 用量（日/月），用于判断还能不能继续生图生视频。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: {}, render: (_args, value) => [textBlock(value)] },
    timeoutMs: 30_000,
    async execute(_args, exec) {
      return await readCredits({ signal: exec?.signal })
    },
  }
}

export function comateTools(attachments) {
  return [imageTool(attachments), videoTool(), pollVideoTool(), creditsTool()]
}

export const MEDIA_GUIDANCE =
  '本机已安装 dsh-comate：除把 WPS Comate 对话模型接进 DSH 外，还提供媒体与额度工具 —— ' +
  'comate_generate_image 生成图片（图会存进会话直接显示，另给 24 小时临时 URL）、' +
  'comate_generate_video 生成视频（可 wait=true 直接等完成）、' +
  'comate_poll_video 查询视频任务、comate_credits 查额度用量。' +
  '都走本机 WPS Comate 登录态与 credits，按次计费（图约 9.6 credits/张，5 秒 480p 视频约 165 credits）。' +
  '用户提到「用 Comate 画图 / 生图 / 生视频 / 出图 / 出片 / 查额度」时用这些工具。'

// ─────────────────────────────────────────────────────────────
// 插件入口
// ─────────────────────────────────────────────────────────────
const SECTION_ORDER = 152

/**
 * 每个能力组独立 ctx.effect + 组内 try/catch。
 * 这样任何一组出错都不会让 apply() 抛出，也不会留下无法回收的注册。
 */
function mountGroup(ctx, label, mount) {
  try {
    ctx.effect(() => {
      const disposers = []
      try {
        mount((dispose) => {
          if (typeof dispose === 'function') disposers.push(dispose)
        })
      } catch (error) {
        loadLog(`${label} 挂载失败：${errText(error)}`)
      }
      return () => {
        for (const dispose of disposers) {
          try {
            dispose()
          } catch {
            /* 单个 disposer 失败不影响其它 */
          }
        }
      }
    })
  } catch (error) {
    loadLog(`${label} 注册 effect 失败：${errText(error)}`)
  }
}

export function apply(ctx, config = {}) {
  loadLog(`apply() entered (name=${name}, config=${JSON.stringify(config)})`)

  // 租户号来自配置（可选），否则运行时自动发现
  configuredCompanyId =
    typeof config?.companyId === 'string' && config.companyId.trim() ? config.companyId.trim() : null

  const enabledList =
    Array.isArray(config?.enabledModels) && config.enabledModels.length > 0
      ? new Set(config.enabledModels)
      : null
  const adapter = new ComateAdapter(enabledList)

  // 先确定租户号，再拉目录；两步都不阻塞 provider 注册
  const catalogReady = (async () => {
    try {
      await ensureCompanyId()
    } catch (error) {
      loadLog(`租户号解析失败：${errText(error)}`)
    }
    try {
      return await resolveCatalog(true)
    } catch (error) {
      loadLog(`resolveCatalog failed: ${errText(error)}`)
      return []
    }
  })()

  // ── 1) 对话 provider（核心：失败就是真失败，让它抛）──
  const disposeAdapter = ctx.llm.registerAdapter([PROVIDER], adapter)
  loadLog(`registerAdapter OK (providers=${PROVIDER})`)

  // ── 2) provider 目录（可配置 provider 列表）──
  mountGroup(ctx, 'configurable-providers', (add) => {
    add(
      ctx.llm.registerConfigurableProviders([
        {
          provider: PROVIDER,
          displayName: DISPLAY_NAME,
          settingsNs: SETTINGS_NS,
          settingsPath: [],
          declared: false,
        },
      ]),
    )
    loadLog('configurable providers registered')
  })

  // ── 3) 媒体工具 ──
  if (config?.mediaTools === false) {
    loadLog('media tools disabled by config')
  } else {
    mountGroup(ctx, 'media-tools', (add) => {
      // attachments 是可选的：拿不到就降级为纯 URL
      const attachments =
        typeof ctx.get === 'function' ? ctx.get('attachments') : undefined
      const tools = comateTools(attachments)
      let ok = 0
      for (const tool of tools) {
        try {
          add(ctx.tools.register(tool))
          ok += 1
        } catch (error) {
          // 重名（典型是旧版本泄漏残留）只跳过，不让整组失败
          loadLog(`工具 ${tool.name} 注册跳过：${errText(error)}`)
        }
      }
      loadLog(`media tools registered (count=${ok}/${tools.length})`)
    })

    // ── 4) 提示词告知 ──
    mountGroup(ctx, 'guidance', (add) => {
      add(
        ctx.systemPrompt.section({
          name: 'plugin:dsh-comate',
          order: SECTION_ORDER,
          text: MEDIA_GUIDANCE,
        }),
      )
      loadLog('guidance section registered')
    })
  }

  ctx.effect(() => () => {
    disposeAdapter?.()
    loadLog('disposed')
  })

  catalogReady.then((list) => {
    loadLog(`ready (models=${list.length}, visible=${adapterCount(adapter)}) build=${BUILD_TAG}`)
    ctx.logger?.info?.(
      `dsh-comate: ${adapterCount(adapter)} 个模型（provider=${PROVIDER}），build=${BUILD_TAG}`,
    )
  })

  resolveSid().catch((error) => {
    loadLog(`resolveSid failed: ${errText(error)}`)
    ctx.logger?.warn?.(`dsh-comate: wps_sid 暂不可用 — ${errText(error)}`)
  })
}

function adapterCount(adapter) {
  return adapter.enabledIds ? adapter.enabledIds.size : models().length
}

export { PROVIDER, DISPLAY_NAME, BASE_URL, BUILD_TAG }
