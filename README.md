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
| `videox_analyze_job({ jobId, detailLevel? })` | 生成建议名；`detailLevel: "chatcut"` 时继续启动可恢复的详细素材档案 |
| `videox_review_job({ jobId })` | 返回带高熵 token 的本地审核 URL 与摘要 |
| `videox_job_status({ jobId })` | 返回进度与错误计数，不返回媒体内容 |

MCP 没有 apply 或 undo 工具。改名与撤销仅存在于审核页的 loopback HTTP 动作：

- `POST /api/jobs/:jobId/apply`
- `POST /api/transactions/:transactionId/undo`

两者都需要与 job 绑定的 Bearer token、当前 revision 和 `confirmed: true`。服务只绑定 `127.0.0.1`，并拒绝非 loopback Host。

## 当前批量命名限制

当前已发布分支的普通命名分析仍是同步整批任务：`videox_analyze_job` 会等待所有文件完成，job 只在整批开始和结束时保存，审核页也不会在分析过程中轮询。因此大目录可能触发 Hermes 的 MCP 等待超时；分析期间即使磁盘已经生成缩略图，页面仍可能暂时显示空建议。退出进程还可能留下无法直接复用的 `analyzing` job。

这些限制不影响“分析不修改原素材”的安全边界，但意味着当前版本尚不适合作为无看护的大批量命名器。请勿把空页面解释为模型没有工作，也不要在同一 job 上重复启动分析。

下一迭代将把普通命名分析改为可停止、可恢复的持久化后台任务，并增加逐文件进度和实时处理页面。设计见 [`docs/superpowers/specs/2026-08-29-videox-durable-naming-jobs-design.md`](./docs/superpowers/specs/2026-08-29-videox-durable-naming-jobs-design.md)。该文档当前是待复核规格，不代表功能已经实现。

## ChatCut 详细素材档案

完成普通命名分析后，可在同一个分析工具上请求 ChatCut 档案，不会增加新的 Hermes 工具：

```json
{
  "jobId": "<ready-job-id>",
  "detailLevel": "chatcut"
}
```

如果 job 仍为 `scanned`，工具会先完成原有命名分析；如果已为 `ready`，会直接复用建议名并在后台生成档案。使用 `videox_job_status({ jobId })` 查看 `archive.completedItems`、`archive.completedSamples` 和 `archive.itemErrors`。完成后会返回：

```text
~/.videox/archives/<jobId>/
├── manifest.json
├── summary.md
├── items/<itemId>.json
└── frames/<itemId>/sample-*.jpg
```

- `manifest.json` 是 ChatCut 的机器读取入口，schema ID 为 `videox.chatcut.material-archive.v1`。
- `items/*.json` 保存逐素材、逐时间点的画面描述、主体、动作、环境、可见文字、构图、画质备注、不确定性、置信度和证据帧路径。
- `summary.md` 提供相同证据的人类可读时间线。
- 图片生成一个观察点；视频目标间隔为 2 秒，至少 3 帧、至多 120 帧，每批最多 6 帧。
- 已完成且来源指纹、模型和采样版本一致的逐素材 JSON 会复用；中断后再次调用可继续。

档案是密集代表性采样，不是逐帧穷举，采样点之间的瞬时事件仍可能遗漏。它不分析音频、不含语音转录，也不推断人物身份或精确地理位置。ChatCut 可以直接读取视觉证据，不必再次调用视觉模型；故事、旁白、选材和剪辑判断仍需结合用户目标与声音上下文完成。

## 数据与隐私边界

默认数据目录是 `~/.videox`；可用 `VIDEOX_DATA_DIR` 指向其他位置。job、事务日志、缓存预览和 ChatCut 档案都写在该目录，不会写到用户素材旁边。JSON 和 Markdown 采用临时文件、`fsync` 和原子 rename 保存。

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

- 自动化测试：17 个测试文件、40 个测试通过；端到端测试验证了生成 JPEG/MP4 的命名分析、ChatCut 档案、审核 API 改名、撤销和原始 SHA-256 恢复。
- Hermes 注册：重复安装可非交互覆盖并由官方 CLI 显示 `5/5 tools enabled`；`hermes mcp test videox` 在 484ms 内连接并发现五个工具，工具列表中没有 apply/undo。
- 本机模型：Ollama `0.33.2` 与 `qwen3.5:4b` 已完成真实图片调用；服务由当前用户登录项启动并只监听 `127.0.0.1:11434`。
- 真实只读素材：一个 28 个顶层 MP4、约 9.4 GB、总时长约 16.3 分钟的目录完成命名分析，28/28 成功、0 错误，前后文件名、大小和 mtime 完全一致。
- ChatCut 档案：同一真实目录生成 28 份逐素材 JSON、393 个视觉采样点和约 218 KB Markdown；最长 7 分 39 秒视频生成 120 个时间点。独立 ChatCut 目录读取验证解析了全部 JSON 和帧，Ollama 调用计数前后不变。
- 安全闭环：从真实目录复制的两个短视频经审核 HTTP 改名并撤销；未确认 apply 返回 400，撤销后名称恢复且 SHA-256 与原件一致，临时素材与数据已移入废纸篓。

## 上游与许可证

Hermes 是外部 MCP 宿主，不是 videoX 的组成或背书方。Qwen、Ollama、FFmpeg、React、Vite、Express、Zod 和 MCP SDK 均为上游依赖。详见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
