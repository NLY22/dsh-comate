# dsh-comate

[![CI](https://github.com/NLY22/dsh-comate/actions/workflows/ci.yml/badge.svg)](https://github.com/NLY22/dsh-comate/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%5E22.19%20%7C%7C%20%3E%3D24-brightgreen)](package.json)

把 **WPS Comate** 接进 [DeepSeek Harness](https://github.com/deepseek-ai)（DSH）：

- **对话模型** —— 模型选择器里多出 `WPS Comate` 分组
- **生图** —— 对话里直接出图，结果存进会话直接显示
- **生视频** —— 一句话生成视频，可阻塞等待或异步轮询
- **额度查询** —— 随时看 credits 用量

不需要 API Key，不需要装依赖。直接复用你本机 WPS Comate 的登录态。

---

## 快速开始

**一行安装**（推荐）：

```bash
dsh plugin --profile web add github:NLY22/dsh-comate
```

装完重启 DSH，**新开会话**即可在模型选择器看到 `WPS Comate` 分组。

<details>
<summary>手动挂进 profile（开发时用）</summary>

```bash
# 1. 确认本机已登录 WPS Comate（装过客户端并登录过即可）
#    Windows 默认读取：~/.wpscomate/agent/auth/user_auth.json

# 2. 把插件挂进 DSH profile
cd ~/.dsh/profiles/desktop

# 加到 dependencies
#   "dsh-comate": "link:/path/to/dsh-comate"
# 加到 dsh.profile.bundles
#   "dsh-comate"

# Windows 建链接（需要用 junction 或 symlink）
mklink /J "%USERPROFILE%\.dsh\profiles\desktop\node_modules\dsh-comate" "D:\path\to\dsh-comate"

# 3. 重启 DSH
```

</details>

> **提示**：每个会话的工具清单在启动时固化。装完插件后请**新开会话**，当前会话看不到新工具。

---

## 工作原理

```
DSH
 ├─ LlmAdapter（对话）
 │    POST /llmproxy/v1/user/chat/completions
 │
 └─ Tools（媒体 / 额度）
      POST /llmproxy/v1/user/images/generations
      POST /llmproxy/v1/user/videos
      GET  /llmproxy/v1/user/videos/{id}[/content]
      GET  /llmproxy/v1/user/credits
      GET  /llmproxy/v1/user/models
   Cookie: wps_sid=<DPAPI 解密本机登录态>
```

三个设计要点：

1. **鉴权用 Cookie 不用 Bearer** —— Comate 网关认 `wps_sid`，且明文只在内存里，不落盘。
2. **自研 SSE 解析** —— 不经过 `pi-ai`，因为它对未声明 `compat` 的 provider 会丢掉顶层 `system` / `tools`，导致模型收不到工具定义。
3. **媒体能力做成工具而非模型** —— 网关的模型目录里只有 `llm-chat` / `llm-multimodal`，没有任何生图生视频条目；媒体是独立端点。

---

## 工具

| 工具 | 作用 | 计费（实测） |
|---|---|---|
| `comate_generate_image` | 文生图，结果存进会话直接显示 | ~9.6 credits/张 |
| `comate_generate_video` | 生视频，`wait=true` 直接等到完成 | ~165 credits/5s·480p |
| `comate_poll_video` | 查询视频任务状态 | — |
| `comate_credits` | 查日 / 月 credits 用量 | — |

### 参数

**生图**

| 参数 | 必填 | 说明 |
|---|---|---|
| `prompt` | ✅ | 图片描述。写清主体、风格、构图、光线、色调 |
| `size` | | `1024x1024` / `768x1344` / `1K` / `2K`，省略由网关决定 |

**生视频**

| 参数 | 必填 | 说明 |
|---|---|---|
| `prompt` | ✅ | 视频描述。写清主体、动作、镜头运动、场景、光线 |
| `size` | | `480p` / `720p`（**这是全部合法值**，`1080p` 会被网关拒绝） |
| `seconds` | | `5` / `10` |
| `wait` | | `true` 阻塞到完成直接给地址；默认 `false` 立刻返回 taskId |

---

## 可用模型

模型清单**不是硬编码的**：启动时拉 `GET /models`，5 分钟缓存，网关增删自动跟随。

以下是 2026-12-17 的实测目录（各家 WPS 企业账号可能不同）：

| 模型 | 档位 | 倍率 | 图片输入 | 思考档位 |
|---|---|---|---|---|
| qwen4-max | pro | 0.65 | 是 | 关/低/中/高 |
| deepseek-v4-pro | pro | 0.40 | 否 | 关/低/中/高 |
| deepseek-v4.1-flash | pro | 0.12 | 是 | 关/低/中/高 |
| MiniMax-M3 | pro | 0.20 | 是 | 全档位 |
| mimo-v2.6-flash | flash | 0.04 | 是 | 全档位 |
| mimo-v2.6-pro | pro | 0.10 | 是 | 全档位 |
| glm-5.3-flash | pro | 0.11 | 是 | 低/高（始终思考） |
| glm-5.4 | max | 0.75 | 是 | 低/中/高（始终思考） |

- **倍率** = `consume_ratio`，越小越省。批量任务推荐 `mimo-v2.6-flash`（0.04）。
- **思考**：`reasoning_effort` 是网关唯一真正解析的字段。插件按各模型 `thinking_levels`
  自动收敛，传了不支持的档位会落回默认档，不会报 `ModelParamsError`。

---

## 配置

### 凭据

按优先级解析：

1. 环境变量 `COMATE_SID`
2. `~/.dsh/comate.json` → `{"sid": "..."}`
3. `~/.wpscomate/agent/auth/user_auth.json` → Windows DPAPI 解密（默认）

macOS / Linux 没有 DPAPI，请用前两种方式。

### 租户号（companyId）

Comate 的模型 ID 形如 `{companyId}/{vendor}/{model}//public`，**每个 WPS 企业不同**。
插件会自动从 `GET /credits` 发现你自己的租户号，通常无需配置。

需要覆盖时：

```bash
# 环境变量
export COMATE_COMPANY_ID=123456789

# 或写进配置文件
echo '{"companyId":"123456789"}' > ~/.dsh/comate.json
```

### 插件选项

profile 的 `cordis.patch.yml`：

```yaml
- id: llm-comate
  name: dsh-comate
  config:
    mediaTools: false        # 只要对话模型，关掉生图生视频
    enabledModels:           # 只暴露指定模型
      - mimo-v2.6-flash
      - glm-5.4
    companyId: "123456789"   # 显式指定租户号（一般不需要）
```

---

## 数据与隐私

| 项目 | 位置 | 说明 |
|---|---|---|
| 登录态 | `~/.wpscomate/agent/auth/user_auth.json` | WPS Comate 自己维护，本插件只读 |
| 模型缓存 | `~/.dsh/comate-models.json` | 目录快照，可安全删除 |
| 加载日志 | `~/.dsh/comate-load.log` | 排查用，不含凭据 |

`sid` 只存在于进程内存，**不写磁盘、不进日志**。

---

## 开发

```bash
npm run check        # 语法检查
npm test             # 回归：挂载 / 回收 / 故障隔离（18 项，无需凭据）

# 下面这些会打真实网关，需要有效登录态
npm run test:offline # 对话链路
npm run test:tools   # 工具调用 + 多轮回放
npm run test:smoke   # 全模型冒烟
npm run test:func    # 生图 / 生视频 / 额度
```

测试会写 `comate-load.log`，设 `COMATE_NO_LOAD_LOG=1` 可静音。

架构细节见 [CONTRIBUTING.md](CONTRIBUTING.md)，版本历史见 [CHANGELOG.md](CHANGELOG.md)。

---

## 排障

| 现象 | 原因 / 处理 |
|---|---|
| 启用报 `cannot get property "xxx" without inject` | `inject` 少声明服务。升到 1.0.0+ |
| 启用报 `duplicate name comate_generate_image` | 旧版泄漏残留。1.0.0+ 会跳过并自愈，彻底干净需重启 DSH |
| 模型列表里没有 `WPS Comate` | 插件未启用，或改了代码没重启。看 `comate-load.log` 末尾有没有 `ready` |
| `MISSING_CREDENTIAL` | 没登录 WPS Comate，或登录态不在默认路径 |
| `AUTH`（HTTP 401） | `sid` 失效，在 WPS Comate 里重新登录即可 |
| `TRANSPORT` | 出站 HTTPS 被拦（代理 / VPN），检查 `comate.wps.cn` 可达性 |
| 模型回空内容 | 思考把输出预算吃满，调大 maxTokens 或降档 |
| 生图 `MULTIMODAL_TOKEN_QUOTA_EXCEEDED` | 该模型额度/权限不可用，换模型或稍后重试 |
| 生视频 `ModelParamsError` 分辨率 | `size` 只接受 `480p` / `720p` |
| 生视频 `TaskIdNotFound` | taskId 不对或任务已过期 |
| 生视频等待超时但没报错 | 返回里带 `timedOut: true`，用 `comate_poll_video` 继续查 |

日志末尾的 `build=` 可以确认当前跑的是哪一版：

```
apply() entered (name=llm-comate, config={})
registerAdapter OK (providers=comate)
configurable providers registered
media tools registered (count=4/4)
guidance section registered
目录就绪 source=live models=8
ready (models=8, visible=8) build=v1.0.0
```

---

## 与其它 provider 共存

本插件只 `insert` 一个 provider 行 + 四个工具，**不改默认模型**、不动其它 adapter。
CodeArts / Qoder / zai / qwen 等路由完全不受影响。

想默认用 Comate：

```yaml
- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: comate
    model: <你的租户号>/xiaomi/mimo-v2.6-flash//public
```

---

## 卸载

```bash
# 一行卸载
dsh plugin --profile web remove dsh-comate

# 或手动（Windows）
# Windows
cmd /c rmdir "%USERPROFILE%\.dsh\profiles\desktop\node_modules\dsh-comate"

# 再从 profile 的 package.json 删掉 dependencies / bundles 里的 dsh-comate，重启 DSH
```

---

## 许可

[MIT](LICENSE)。

模型与额度归 WPS Comate 所有。本项目只是把**你本机已有**的登录态接进 DSH，
不提供、不代理、不转售任何模型服务，也不存储任何凭据。
