/**
 * 租户（companyId）解析
 *
 * Comate 的模型 ID 形如 `{companyId}/{vendor}/{model}//public`，
 * 其中 companyId 是**每个 WPS 企业各不相同的租户号**，
 * 因此绝不能硬编码 —— 否则插件只能给写代码的人自己用。
 *
 * 解析顺序：
 *   1. 环境变量 COMATE_COMPANY_ID
 *   2. ~/.dsh/comate.json 的 companyId 字段
 *   3. GET /credits 响应里的 data.companyId（真实值，自动发现）
 *   4. 从 ~/.dsh/comate-models.json 缓存里提取
 *
 * 第 3 步是主路径：只要 WPS Comate 登录态有效，就能自动拿到自己的租户号。
 */

const CREDITS_URL = 'https://comate.wps.cn/llmproxy/v1/user/credits'

/** @type {{ id: string, at: number } | null} */
let cache = null
const TTL_MS = 30 * 60 * 1000

/** 从模型 ID 里取出租户段。`696403933/zhipu/glm-5.4//public` → `696403933` */
export function companyIdFromModelId(modelId) {
  if (typeof modelId !== 'string') return null
  const head = modelId.split('/')[0]
  return /^[0-9]+$/.test(head) ? head : null
}

/**
 * 从一个已解析的模型列表里推断租户号（纯本地，不发请求）。
 * 用于缓存命中或快照兜底。
 */
export function companyIdFromModels(list) {
  if (!Array.isArray(list)) return null
  for (const m of list) {
    const id = companyIdFromModelId(m?.id)
    if (id) return id
  }
  return null
}

/**
 * 通过网络自动发现租户号。
 * @param {{ sid: string, userAgent?: string, signal?: AbortSignal, fetchImpl?: typeof fetch }} options
 */
export async function discoverCompanyId({ sid, userAgent, signal, fetchImpl = fetch }) {
  const response = await fetchImpl(CREDITS_URL, {
    headers: {
      accept: 'application/json',
      cookie: `wps_sid=${sid}`,
      ...(userAgent ? { 'user-agent': userAgent } : {}),
    },
    ...(signal ? { signal } : {}),
  })
  if (!response.ok) throw new Error(`GET /credits HTTP ${response.status}`)
  const payload = await response.json()
  const id = payload?.data?.companyId
  if (typeof id !== 'string' && typeof id !== 'number') {
    throw new Error('GET /credits 未返回 companyId')
  }
  const text = String(id).trim()
  if (!/^[0-9]+$/.test(text)) throw new Error(`companyId 格式异常：${text}`)
  return text
}

/**
 * 解析当前租户号，带内存缓存。
 *
 * @param {object} options
 * @param {() => Promise<string>} options.getSid        取 wps_sid
 * @param {string} [options.configured]                 配置里写死的值（优先级最高）
 * @param {() => Promise<unknown>} [options.getCachedModels] 读磁盘模型缓存
 * @param {string} [options.userAgent]
 * @param {(msg: string) => void} [options.log]
 * @param {boolean} [options.force]
 */
export async function resolveCompanyId({
  getSid,
  configured,
  getCachedModels,
  userAgent,
  log,
  signal,
  fetchImpl,
  force = false,
} = {}) {
  const fromEnv = process.env.COMATE_COMPANY_ID?.trim()
  if (fromEnv) return fromEnv
  if (typeof configured === 'string' && /^[0-9]+$/.test(configured.trim())) {
    return configured.trim()
  }

  const now = Date.now()
  if (!force && cache && now - cache.at < TTL_MS) return cache.id

  // 主路径：问网关
  try {
    const sid = await getSid()
    const id = await discoverCompanyId({ sid, userAgent, signal, fetchImpl })
    cache = { id, at: now }
    log?.(`租户号自动发现成功：${id}`)
    return id
  } catch (error) {
    log?.(`租户号自动发现失败：${error instanceof Error ? error.message : String(error)}`)
  }

  // 兜底：从磁盘模型缓存里提取
  try {
    const cached = await getCachedModels?.()
    const id = companyIdFromModels(cached?.models ?? cached)
    if (id) {
      cache = { id, at: now }
      log?.(`租户号从磁盘缓存推断：${id}`)
      return id
    }
  } catch {
    /* 忽略 */
  }

  throw new Error(
    '无法确定 WPS Comate 租户号（companyId）。' +
      '请在 ~/.dsh/comate.json 写入 {"companyId":"..."}，' +
      '或设置环境变量 COMATE_COMPANY_ID。',
  )
}

export function invalidateCompanyId() {
  cache = null
}
