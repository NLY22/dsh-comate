# 变更日志

本项目遵循 [语义化版本](https://semver.org/lang/zh-CN/)，
格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。

## [1.0.1] - 2026-12-18

### 新增

- 插件图标：`assets/icon.svg` 与 128 / 180 / 256 / 512 四档 PNG

一个「对话 + 生成」标记：圆角对话气泡承载对话模型，右上四角星表示生图 / 生视频能力。按 DSH 图标规范绘制（36×36 viewBox、纯自包含几何、不画底方块），已在 36 / 48 / 72px 实际显示尺寸下验证可辨识。

### 变更

- `package.json` 增加 `icon` 字段，`files` 纳入 `assets/`

---

## [1.0.0] - 2026-12-18

首次以可复用开源项目发布。相对内部版本做了通用化改造与健壮性加固。

### 新增

- `comate_credits` 工具：查询日 / 月 credits 用量
- 生图结果会落盘为会话附件，GUI 内直接显示（不再只是一条会过期的 URL）
- 生视频支持 `wait=true`：阻塞轮询到完成，直接返回视频地址
- `lib/tenant.mjs`：租户号（companyId）动态解析，模型 ID 运行时拼装
- 网络容错：视频轮询容忍瞬时失败、额度查询单边失败不整体报错
- `npm test` 回归套件：挂载 / 回收 / 故障隔离共 18 项

### 变更

- 模型目录改为实时拉取 `GET /models`，替代硬编码清单
- 内置快照只存 `vendor/model`，companyId 运行时注入
- 思考档位按各模型 `thinking_levels` 收敛，不再硬编码两档
- `package.json` 补齐 repository / homepage / bugs / scripts 等开源元数据

### 修复

- **致命**：`inject` 漏声明 `systemPrompt`，访问 `ctx.systemPrompt` 抛错，
  导致已注册的三个工具永久泄漏、插件此后永久启用失败
- `pollVideo` 只看响应体不看状态码，导致不存在的任务返回 404 被误判为成功
- 视频任务查询失败会中断整个等待流程
- 测试文件硬编码绝对路径，导致 CI 在干净环境必然失败

### 移除

- `@earendil-works/pi-ai` 依赖（代码早已不 import，属历史残留）
- 诊断用的临时脚本移入 `_archive/`（不入库）

---

## [0.2.0] - 2026-12-17

### 新增

- 生图 endpoint `/images/generations` 接入
- 生视频 endpoint `/videos` + `/videos/{id}` + `/videos/{id}/content` 接入
- 模型目录改为实时拉取

### 修复

- 旧版硬编码的 `glm-5.2` / `glm-5.3` 已下线，改用实时目录

> 此版本引入 `inject` 缺失缺陷，见 1.0.0 修复项。

---

## [0.1.0] - 2026-11-08

### 新增

- 把 WPS Comate 注册为 DSH 的 LLM provider
- DPAPI 解密本机登录态取得 `wps_sid`
- 自研 SSE 解析（规避 pi-ai 丢 `system` / `tools` 的问题）
- 8 个模型的硬编码清单与思考开关
