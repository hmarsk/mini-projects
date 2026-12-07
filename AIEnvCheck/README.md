# AIEnvCheck v0.2 · Google AI / Codex / Claude 深度账号环境体检仪

纯 Node.js（v20+）零外部依赖的本地诊断工具，**Windows / macOS 双端双击即用**，100% 本地运行不上传任何密钥或隐私。

## 6 大深度体检能力

1. **IPv4 / IPv6 双栈出口防泄露**：分别独立探测 IPv4 与 IPv6 出口国家，精准捕获“IPv4 走代理但 IPv6 偷跑回国内/香港”的高危封号隐患。
2. **IP 纯净度威胁情报评分**：接入 `ipapi.is`（含 `ipwho.is` / `ip-api.com` 三级容灾），识别机房/云商、已知 VPN/代理、Tor 及 Abuser 滥用标记，给出 0~100 纯净度评分。
3. **浏览器指纹一致性 + WebRTC 泄露实测**：实时检测浏览器 STUN WebRTC 是否泄露真实公网 IP，并核对浏览器时区、语言与出口 IP 所在国家是否冲突、系统时钟是否偏移。
4. **三大平台 6 端点连通与地区封锁实测**：覆盖 Google AI (`gemini.google.com` + API)、OpenAI / Codex (`chatgpt.com` + API)、Anthropic Claude (`claude.ai` + API)。
5. **自定义代理指定 & 多节点一键横评**：无需改系统代理，直接在页面填多个代理端口（如 `127.0.0.1:10808`、`127.0.0.1:7890`、`直连`）并发测速比拼，自动标出最优节点。
6. **API Key 真实探活与可用模型列表**：临时填入 Gemini / OpenAI / Claude API Key（仅存内存绝不落盘），实测 Key 有效性并列出可用模型。

## 启动方式（Win / Mac 通用）

- **macOS 免装任何环境（推荐）**：直接在 GitHub Actions 的 `Build AIEnvCheck macOS Standalone App` 最新任务底部下载 **AIEnvCheck-macOS-Standalone-Apps**（M 芯片选 `arm64`，Intel 选 `x64`），解压得到 `AIEnvCheck.app` 拖入 `/Applications` 双击即开（首次打开若提示未公证，终端执行一次 `xattr -cr /Applications/AIEnvCheck.app`）。
- **Windows**：直接双击 [打开体检仪.bat](./打开体检仪.bat)
- **macOS（已装 Node.js）**：直接双击 [打开体检仪.command](./打开体检仪.command)（首次若提示无执行权限，在终端跑一次 `chmod +x 打开体检仪.command` 即可）
- **命令行模式**：
  ```bash
  cd AIEnvCheck
  npm run check   # 终端彩色报告（支持 --json）
  npm run ui      # 启动可视化仪表盘 http://127.0.0.1:8790
  npm test        # 运行单元测试
  ```
