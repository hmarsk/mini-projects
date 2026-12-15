# AntiEntropyOps

基于**开放业务反熵增双循环架构 + 分级受控 RSI（递归自我改进）**构建的本地后台服务守护与自进化控制面（纯 Node.js 零依赖）。

## 架构映射
- **内循环（`src/supervisor.mjs`）**：确定性托管 `PTDeck`、`cloudflared (pt.u1s1.cc)`、`ESPBridge`、`AIEnvCheck`，挂载显式多态开关（`enabled`、`healthTimeoutMs`、`restartBackoffMs`、`edgeBindAddress`），执行定期探活、指数退避重启、10 分钟熔断与 Windows 进程树清理。
- **唯一星型总线 `G`（`src/bus.mjs`）**：原子落盘 `data/daemon.state.json`（临时文件 + `.bak` 快照），定长日志环与指标滑窗，严防爆盘与状态损坏。
- **外循环四零耦合模块（`src/rsi.mjs`）**：
  - **M1 旁路诊断参谋**：自动发现物理网卡 IP 漂移、健康探活连续超时、服务熔断/高故障率，写入 `G-1`；
  - **M2 分级人在环路网关**：`L1`（开关/参数级）自动放行并验真，`L2`（高风险恢复/代码排查）强制等待人工 `Yes/No` 裁决写入 `G-2`；
  - **M3 去噪验证器**：对比生效前后窗口，稳定则固化（🟢）沉淀先验，恶化或熔断则自动回滚（🔴）至变更前开关快照；
  - **M4 定长自认知底座**：按 `patternKey` 去重蒸馏，锁死历史长度上限，持续沉淀免打扰常识与有效先验至 `G-4`。

## 使用方式
- 启动控制面：`npm start`（访问 `http://127.0.0.1:8799`）
- 运行测试：`npm test`
- 注册 Windows 登录自启（独立常驻，脱离 IDE 重启影响）：`powershell -ExecutionPolicy Bypass -File src/install-task.ps1`
