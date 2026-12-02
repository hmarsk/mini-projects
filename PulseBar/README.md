# PulseBar

极简原生 macOS 顶部菜单栏常驻状态监控小工具（macOS 13+，零第三方依赖）。

## 核心能力

1. **本机软件 / 进程存活**：检查指定 GUI 软件（如 `Docker`、`Clash Verge`）或后台进程（如 `redis-server`）是否在运行。
2. **本地端口监听**：检查本地 IPv4 (`127.0.0.1`) / IPv6 (`::1`) 开发端口（如 `3000`、`6379`）是否存活。
3. **网页关键字校验**：定时检查指定网页是否可访问且包含期望文字（如状态字样、库存字样）。
4. **网页内容变化监控**：自动剥离动态脚本/样式噪音计算正文摘要，内容变化时菜单栏高亮并推送系统通知，支持一键打开确认。

## 获取与运行方式

### 方式一：直接下载 GitHub Actions 构建包
在仓库 Actions 的 `Build PulseBar macOS App` 最新成功任务中下载 `PulseBar.app.zip`，解压后拖入 `/Applications` 打开即可。
> 若首次打开提示未公证，可在终端执行一次：`xattr -cr /Applications/PulseBar.app`

### 方式二：在 Mac 本地编译打包
```bash
cd PulseBar
swift test
bash scripts/package.sh
open build/PulseBar.app
```
