# videoX

videoX 是一个本地优先的图片/视频批量改名助手。Hermes 只能调用五个只读或分析工具；真正的文件改名和撤销只会在绑定 `127.0.0.1` 的审核页中，经有效 token、当前 revision 和用户明确勾选确认后发生。

## V1 范围

- 只扫描用户指定文件夹的顶层，不递归、不跟随软链接。
- 图片：`.jpg`、`.jpeg`、`.png`、`.webp`、`.heic`。
- 视频：`.mp4`、`.mov`、`.m4v`、`.mkv`。
- 视频在时长的 15%、50%、85% 抽取三张代表帧。
- 通过本机 Ollama 的 `qwen3.5:4b` 进行视觉分析，不上传媒体。
- 默认文件名为 `{date}_{title}_{identifier}`，保留并小写化原扩展名。
- 审核页支持编辑、逐项选择、冲突提示、显式应用和单批次撤销。

不会监听文件夹、后台自动改名、递归处理、转录音频、识别人脸、推断地理位置、调用云视觉服务、移动文件或删除文件。

## 环境要求

- macOS Apple Silicon（V1 验证平台）
- Node.js `>=22.22.0` 和 npm
- FFmpeg/FFprobe
- Hermes CLI
- 可选但分析必需：Ollama 与 `qwen3.5:4b`

安装 FFmpeg：

```bash
brew install ffmpeg
```

Ollama 必须由用户明确安装。videoX 不会静默安装系统软件：

1. 从 [Ollama 官方下载页](https://ollama.com/download) 安装。
2. 启动服务：`ollama serve`。
3. 下载模型：`ollama pull qwen3.5:4b`。
4. 验证：`ollama list`。

Ollama 当前的 `qwen3.5:4b` 默认包约 3.4 GB，支持图片输入。上游 Qwen3.5 4B 模型使用 Apache-2.0 许可证。

## 源码安装与诊断

```bash
npm install
npm run build
npm run check:setup
```

`check:setup` 只读取并报告 Node 入口、Hermes、FFmpeg/FFprobe 和 Ollama 命令状态，不修改 Hermes 配置，也不安装缺失软件。即使 Ollama 尚未安装，扫描与审核入口仍然可用；分析会返回明确的安装引导。

## 注册到 Hermes

```bash
npm run install:hermes
hermes mcp test videox
```

安装器只调用官方 CLI，等价参数为：

```bash
hermes mcp add videox --command "$(command -v node)" --args "/absolute/path/to/videoX/apps/server/dist/mcp.js"
```

它不会直接编辑 `~/.hermes/config.yaml`，也不会修改 Hermes Agent 仓库。若 Hermes 会话已经打开，注册后在该会话中执行 `/reload-mcp`。

## Hermes 工具

| 工具 | 行为 |
| --- | --- |
| `videox_setup_status()` | 报告 FFmpeg、Ollama 服务和模型就绪状态 |
| `videox_scan_folder({ folderPath })` | 只读扫描顶层支持格式并创建 job |
| `videox_analyze_job({ jobId })` | 创建缓存预览、调用本地模型并生成建议名 |
| `videox_review_job({ jobId })` | 返回带高熵 token 的本地审核 URL 与摘要 |
| `videox_job_status({ jobId })` | 返回进度与错误计数，不返回媒体内容 |

MCP 没有 apply 或 undo 工具。改名与撤销仅存在于审核页的 loopback HTTP 动作：

- `POST /api/jobs/:jobId/apply`
- `POST /api/transactions/:transactionId/undo`

两者都需要与 job 绑定的 Bearer token、当前 revision 和 `confirmed: true`。服务只绑定 `127.0.0.1`，并拒绝非 loopback Host。

## 数据与隐私边界

默认数据目录是 `~/.videox`；可用 `VIDEOX_DATA_DIR` 指向其他位置。job、事务日志和缓存预览都写在该目录，不会写到用户素材旁边。JSON 采用临时文件、`fsync` 和原子 rename 保存。

分析请求只发送到 `http://127.0.0.1:11434/api/chat`。图片预览或视频代表帧以 base64 送给本机 Ollama，不会发往云端。MCP 响应不返回 base64 预览，也不会单独泄露审核 token。

## 改名、撤销与恢复

应用前会再次检查：顶层路径、非软链接、文件 fingerprint、目标扩展名、目标冲突和文件夹边界。改名使用同目录两阶段算法，先进入唯一隐藏临时名，再进入最终名；swap 和仅大小写变化因此可安全处理。每次文件系统操作前后都会更新事务日志。

成功应用后，请在同一审核页点击“撤销本次改名”。如果应用后的目标文件被外部修改，撤销会拒绝覆盖。发生异常时保留 `${VIDEOX_DATA_DIR:-~/.videox}/transactions/<transactionId>.json`；不要手动删除或猜测临时文件，先保留素材目录和日志，再检查事务中的 `status`、`pendingOperation`、`stagedOperationIds` 和 `completedOperationIds`。

## 开发验证

```bash
npm test
npm run typecheck
npm run build
npm run test:e2e
```

所有自动化和端到端测试只使用测试进程生成的临时图片/视频及 fake Ollama；不读取或改名真实用户素材。

### 2026-08-29 实机验收记录

以下命令已在 macOS Apple Silicon 上按顺序通过：

```bash
npm test
npm run typecheck
npm run build
npm run test:e2e
npm run install:hermes
hermes mcp test videox
```

- 自动化测试：13 个测试文件、26 个测试通过；端到端测试另外验证了生成 JPEG/MP4 的分析、审核 API 改名、撤销和原始 SHA-256 恢复。
- Hermes 注册：官方 CLI 显示 `5/5 tools enabled`；`hermes mcp test videox` 在 479ms 内连接并发现五个工具，工具列表中没有 apply/undo。
- 隔离 Hermes 会话：`videox_setup_status` 报告 FFmpeg/FFprobe 就绪，Ollama 服务和模型未就绪并返回官方安装引导；`videox_scan_folder` 对生成的顶层 JPEG/MP4 返回 `itemCount: 2`，忽略嵌套图片和软链接，素材名称保持不变。
- 当前限制：本机尚未安装 Ollama，因此真实 `qwen3.5:4b` 分析仍不可用。安装并启动本地运行时、执行 `ollama pull qwen3.5:4b` 后，才应进行本地模型分析验证。

## 上游与许可证

Hermes 是外部 MCP 宿主，不是 videoX 的组成或背书方。Qwen、Ollama、FFmpeg、React、Vite、Express、Zod 和 MCP SDK 均为上游依赖。详见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
