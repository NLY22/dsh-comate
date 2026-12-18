# 参与贡献

感谢你愿意改进 `dsh-comate`。下面是让改动顺利合入的约定。

## 环境要求

- Node.js `^22.19.0 || >=24.0.0`
- 一个可用的 WPS Comate 账号（本机已登录），用于跑真实链路测试
- Windows 上凭据通过 DPAPI 解密；macOS / Linux 请用 `COMATE_SID` 环境变量

## 本地开发

```bash
git clone https://github.com/NLY22/dsh-comate.git
cd dsh-comate

# 语法检查
npm run check

# 不需要真实凭据：挂载 / 回收 / 故障隔离
npm test

# 需要真实凭据：打真实网关
npm run test:offline   # 对话链路
npm run test:tools     # 工具调用 + 多轮回放
npm run test:smoke     # 全模型冒烟
npm run test:func      # 生图 / 生视频 / 额度
```

挂进 DSH profile 的方式见 README 的「安装」一节，用 `link:` 指向你的工作副本即可。

## 提交前请确认

1. `npm run check` 通过
2. `npm test` 18 项全绿
3. 改动涉及网关调用时，跑过对应真实测试
4. 没有把个人租户号、sid、日志写进代码或提交

## 代码约定

- **零运行时依赖**。加依赖前先说明理由——这个插件的价值之一就是不用装东西。
- **不要硬编码租户号**。模型 ID 一律经 `lib/tenant.mjs` 动态拼装。
- **不要硬编码路径**。凭据路径要能被配置覆盖。
- 每个能力组用 `mountGroup()` 包裹，保持「任一组失败不影响其它组」。
- 注释写「为什么」，不写「是什么」。

## 提交信息

用 [Conventional Commits](https://www.conventionalcommits.org/)：

```
feat: 新增 comate_credits 工具
fix: inject 漏声明 systemPrompt 导致工具泄漏
docs: 补充 macOS 凭据配置
test: 覆盖视频轮询的网络抖动重试
```

## 报告问题

请附上：

- DSH 版本、Node 版本、操作系统
- `~/.dsh/comate-load.log` 末尾 20 行
- 复现步骤与期望行为

**提交日志前请先删掉任何 `wps_sid`、cookie、公司 ID 等敏感信息。**

## 安全

不要在任何 issue、PR 或讨论中粘贴：

- `wps_sid` 或 cookie
- `~/.wpscomate/agent/auth/user_auth.json` 的内容
- 公司 ID / userId（如与身份绑定）

发现凭据泄漏请走私下渠道，不要开公开 issue。
