# AntiEntropyCanvas 使用指南

> 🚀 **免安装在线体验**：[https://anti-entropy-canvas.onrender.com/](https://anti-entropy-canvas.onrender.com/)（已开启安全演示沙箱 `AEC_DEMO_MODE=true`）
>
> **第一性原理**：把复杂的多 CLI 编排、分支隔离、串行合入与自进化全部收进后台，你只需要在顶部输入一句目标，画布上实时看全局，只在真正需要拍板时介入。

---

## 1. 30 秒快速启动

- **运行环境**：Node.js `>= 22.5`（推荐 `v24+`，内置 `node:sqlite`，**零第三方依赖、无需 `npm install`**）。
- **支持的 CLI**：本机安装任意即可自动识别——`AGY CLI (agy)`、`Codex CLI`、`Claude Code`，以及开箱即用的 `Shell / Test Runner`。

```bash
git clone https://github.com/hmarsk/mini-projects.git
cd mini-projects/AntiEntropyCanvas
npm start
```

启动后在浏览器打开：**`http://127.0.0.1:4310`**

---

## 2. 极简 1 步上手：一句话自动开跑

![AntiEntropyCanvas 极简 macOS 主界面](./images/canvas-minimal.png)

打开页面后，95% 的日常操作只需要在顶部居中的 **Spotlight 任务栏**完成：

1. **项目目录**：填入你的本地 Git 仓库路径（默认自动填入启动目录）。
2. **执行引擎**：默认「`自动选择 CLI`」（按本机已安装情况优先选用 `AGY / Codex / Claude`，未安装则回退 `Shell`），也可手动指定。
3. **输入目标并回车**：例如 `给登录接口加上限流并补充单元测试`，点击 **开始**。

接下来系统后台的 **Autopilot** 会全自动完成整条链路：
- 自动在画布生成「**实现 → 自动验收**」协作拓扑；
- 自动为 Git 仓库分配独立 **Worktree 分支与隔离端口段**，多任务并发互不覆盖；
- 实现通过后自动进入**串行合入队列**（先检主干是否干净防丢本地代码 → `merge` → 组合复验，失败自动回滚）；
- 上游完成后，只将精炼的**结构化变更摘要**（而非冗长原始日志）自动接力给下游节点。

---

## 3. 实时观察 RSI 自进化：灵动岛与熵减脉搏

![RSI 灵动岛、极光光环与熵减脉搏浮层](./images/rsi-kinetic.png)

系统在每次任务完成后，会在后台静默执行反熵增外循环（验真固化 / 护栏回滚 / 定长经验蒸馏 / 策略巡检），你**无需手动触发任何进化按钮**：

- **平时（安静态）**：画布顶部中央悬浮一颗极细毛玻璃药丸，显示 `自愈运行中 · 100%`。
- **进化瞬间（脉冲态）**：当后台完成验真固化、护栏止损回滚或提炼出新经验时，顶部灵动岛自动弹性撑开并点亮极光边框实时播报；画布上的连线会流动发光粒子，注入新经验的节点外圈泛起旋转极光光晕。
- **展开熵减脉搏**：点击顶部灵动岛药丸即可展开浮层，查看**任务一次通过率趋势曲线**与**最近进化心跳流**；点击右上角 **「✨ 演示一轮进化」** 可随时现场预览完整动效（不修改真实业务数据）。

---

## 4. 高频交互速查

| 场景 | 操作方式 |
| :--- | :--- |
| **画布平移 / 缩放** | 拖拽空白处平移；滚轮以鼠标为中心缩放。缩小至远景（`< 38%`）自动切换为「全局健康灯」宏观视图 |
| **查看或接管终端** | 点击节点卡片上的 **「终端」** 弹出底部终端抽屉（最多同时保活 4 个，切换不丢滚动位置），底部输入框可直接发送 `stdin` 交互 |
| **查看或微调节点** | 单击任意节点，右侧毛玻璃浮层自动滑出；点击画布空白处或右上角 `✕` 即收起 |
| **只看关键异常（待处理）** | 只有出现合入冲突、风险中断或高把握优化建议时，右上角 **「待处理」** 才会亮起橙色角标。可点 **「同意」** 或 **「驳回并记规矩」** |
| **写下团队硬规矩** | 点击右上角 **「团队约定」**，可查看系统自动沉淀的经验，或手动添加一条**硬规矩**（永不被压缩，后续所有 CLI 启动自动遵守） |
| **收纳已完成任务** | 按住 `Ctrl`（macOS 用 `⌘`）多选多个已完成节点 → 点右上角 **「更多 ▾ → 收纳选中节点为胶囊」**，双击胶囊随时展开回溯 |
| **高级手动编排** | 点右上角 **「更多 ▾」** 可手动添加任意 CLI 节点、开启连线模式、重置画布视口，或查看本机已就绪的 CLI 引擎 |

---

## 5. 接入任意其他 CLI（零代码配置 / 让 AI 帮你配）

系统通过声明式配置文件 **[`cli-providers.json`](../cli-providers.json)**（以及不纳入 Git 追踪的个人本地覆盖文件 `data/cli-providers.json`）动态驱动所有 CLI 引擎。前后端无需改任何代码，新增配置后重启 `npm start` 即可自动探测并出现在画布下拉框与菜单中。

### 配置格式
在 `cli-providers.json` 或 `data/cli-providers.json` 的 `providers` 数组中追加一条即可：

```json
{
  "providers": [
    {
      "id": "qwen",
      "label": "Qwen Code",
      "binary": "qwen",
      "args": ["-p", "{{prompt}}"],
      "priority": 75
    }
  ]
}
```

- `id`：唯一英文标识（如 `qwen`、`kimi`、`goose`、`cursor-agent`）。
- `label`：前端显示的引擎名称。
- `binary`：终端命令名或绝对路径（系统自动用 `where.exe` / `which` 探测，且强制禁用 `shell: true` 防命令注入）。
- `args`：参数数组，支持占位符 `{{prompt}}`（已拼装上游结构化摘要与团队硬规矩）、`{{context_file}}`（上下文文件路径）、`{{cwd}}`（当前工作目录）。
- `priority`：数字越大，在「自动选择 CLI」模式下优先级越高。

### 一键让 AI 帮你自动配置（直接复制给你的 AI 助手）

> 帮我检查本机已安装的 `<某某 CLI>` 命令行名称和它的非交互单次执行参数（`--help`），然后把它按规范添加到 `AntiEntropyCanvas/data/cli-providers.json`（格式参考 `AntiEntropyCanvas/cli-providers.json`）。

---

## 6. 云端部署与直接调用 LLM API（Docker）

除了本机跑 CLI，系统也支持部署到云服务器并直接调用 OpenAI / DeepSeek / OpenRouter 等兼容 HTTP API（可与 CLI 混编）：

```bash
export AEC_AUTH_TOKEN="your-strong-secret"
export OPENAI_API_KEY="sk-..."
# 可选：切换 DeepSeek / OpenRouter 等兼容端点
# export OPENAI_API_URL="https://api.deepseek.com/v1/chat/completions"
# export OPENAI_MODEL="deepseek-chat"
docker compose up -d
```

- **公网安全锁**：设置 `AEC_AUTH_TOKEN` 后，浏览器访问会自动弹出 macOS 毛玻璃口令锁；外部 Agent 调用需带 `Authorization: Bearer <token>`。
- **目录白名单**：通过 `AEC_ALLOWED_ROOTS=/workspace` 锁定允许操作的目录，防止越权路径访问。
- **纯 API 模式**：设置 `AEC_DISABLE_SHELL=true` 可彻底关闭自定义 Shell 执行，仅运行受控的 `http_api` 节点。

---

## 7. 工作流与合入检查（v1.4.1）

- **多画布与 Blueprints**　在本机画布栏切换项目。在「工作流模板」保存当前流程，套用时会向当前画布追加节点并自动执行，先核对顶栏项目目录。
- **写域碰撞与 MDL 预算**　在节点详情填写逗号分隔的写域路径，查看与其他节点重叠的范围。展开「复杂度预算」限制改动行数、文件数和新增依赖，留空沿用全局配置。
- **需求守恒与假设证伪**　打开「守恒」跟踪需求和验证证据，记录假设及依赖节点。假设被证伪后，受影响的合入会被拦截。核对风险后可在「待处理」选择「确认风险并合入」，预算超额仍需单独确认。
- **连线上下文裁剪**　点击连线预览下游输入，可排除字段、限制摘要长度或附加备注。
- **平行宇宙竞速**　在 Git 项目中打开「平行宇宙竞速」，选择多个引擎运行同一目标，比较变更和验证结果后择优合入。
- **闭环演示**　开启 `AEC_DEMO_MODE=true` 后点击「反熵增闭环」，或调用 `POST /api/demo/launch-closed-loop`。此操作会替换当前演示数据。

## 8. 延伸阅读与测试验证

- 运行端到端自动化验证（覆盖总线契约、并发 Worktree 隔离、串行合入回滚、外循环 `M1/M3/M4` 与 `Autopilot` 一句话闭环）：
  ```bash
  npm test
  ```
- 完整架构设计与双模型交叉评审记录：[docs/ARCHITECTURE.md](./ARCHITECTURE.md)
