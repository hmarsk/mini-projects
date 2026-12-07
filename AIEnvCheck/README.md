# AIEnvCheck · Google AI / Codex / Claude 账号与环境体检仪

纯 Node.js（v20+）零外部依赖的本地诊断工具（Windows / macOS 通用），100% 本地运行不上传任何隐私或密钥。

## 检测项

1. **公网出口 IP 与纯净度**：自动多源探测出口 IP、国家/城市、是否处于三大 AI 支持地区，以及 ASN 机房/家宽风险提示。
2. **三大 AI 平台服务端可达性与延迟**：分别实测 `gemini.google.com`、`generativelanguage.googleapis.com`、`chatgpt.com`、`api.openai.com`、`claude.ai`、`api.anthropic.com`，精准区分“缺 Key 正常直达”与“地区 403 封锁 / Cloudflare 盾”。
3. **本机 AI 开发环境体检**：检测系统代理与终端代理环境变量是否一致、检测 `gemini` / `codex` / `claude` CLI 安装与版本、脱敏检查 API Key 环境变量及本地认证目录。

## 使用方法

```bash
cd AIEnvCheck

# 1. 终端一键彩色体检报告（支持 --json 导出）
npm run check

# 2. 启动本地浏览器可视化体检仪表盘 (http://127.0.0.1:8790)
npm run ui

# 3. 运行单元测试
npm test
```

> 如本机开了代理客户端但终端未自动走代理，可在 PowerShell 中运行：
> `$env:HTTPS_PROXY="http://127.0.0.1:<代理端口>"; $env:NODE_USE_ENV_PROXY="1"; npm run check`
