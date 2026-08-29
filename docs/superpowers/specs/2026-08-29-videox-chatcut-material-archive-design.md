# videoX ChatCut 素材档案设计

## 目标

在不改变 videoX V1 安全边界的前提下，为已扫描的图片和视频生成可被 ChatCut 直接读取的、本地持久化的视觉素材档案。ChatCut 应能依据时间点、可见主体、动作、环境、构图、可见文字和画质备注检索素材，而不必再次调用视觉模型。

videoX 只提供时间对齐的画面观察，不替 ChatCut 判断完整故事、旁白逻辑或剪辑结论。音频、语音转录、人脸身份和精确地理位置不在本功能范围内。

## 不变的安全边界

- Hermes MCP 仍然只有五个工具，不增加 apply 或 undo 工具。
- 真实改名和撤销仍然只能从绑定 `127.0.0.1` 的审核页触发，并要求 job token、当前 revision 和 `confirmed: true`。
- 仍然只扫描文件夹顶层，不递归、不跟随软链接。
- 原媒体不会被移动、删除、覆盖或旁路改名。
- 所有视觉请求只发往 `http://127.0.0.1:11434/api/chat` 的本机 Ollama `qwen3.5:4b`。
- MCP 响应只返回状态与本地档案路径，不返回 base64 图片或审核 token。
- 现有用于命名的 15%、50%、85% 三帧策略保持不变。

## 用户流程

现有 `videox_analyze_job` 增加可选输入：

```json
{
  "jobId": "...",
  "detailLevel": "chatcut"
}
```

`detailLevel` 缺省为 `naming`，保持 V1 行为。`chatcut` 模式在命名分析完成后启动可恢复的素材档案生成，并返回档案状态。`videox_job_status` 返回档案进度；完成后返回 `manifestPath` 和 `summaryPath`。工具总数仍为五个。

长时间档案生成不占住一次 MCP 调用。服务在进程内后台执行，并在每个素材完成后持久化进度。若 Hermes 或 videoX 进程中断，再次调用相同 job 的 `detailLevel: "chatcut"` 会复用已经完成且指纹、模型和采样版本仍匹配的逐素材 JSON。

## 采样策略

### 命名预览

视频继续只抽取时长 15%、50%、85% 的三帧。该结果用于短标题和建议文件名，不宣称覆盖完整视频。

### ChatCut 视觉时间线

图片生成一个时间点为 `0` 的观察。

视频按以下确定性规则生成时间点：

1. 时长不大于 1 秒：取中点一帧。
2. 其他视频：从 `min(0.5, duration / 2)` 到 `max(start, duration - 0.5)` 均匀采样。
3. 目标间隔为 2 秒；样本数至少 3，至多 120。
4. 时间戳保留三位小数并去重。

因此 7 分 39 秒视频最多生成 120 个观察点，平均间隔约 3.85 秒；短视频通常约每 2 秒一个观察点。档案必须明确声明它是密集代表性采样，不是逐帧穷举，采样点之间的瞬时事件仍可能缺失。

每批最多向模型发送 6 张按时间排序的图片。提示词提供稳定的 `sampleIndex`，模型只返回可观察事实。代码把模型结果与代码生成的时间戳重新绑定，不允许模型自行发明时间。

## 视觉观察契约

每个采样点保存：

```ts
interface VisualObservation {
  sampleIndex: number;
  timestampSeconds: number;
  timestamp: string; // HH:MM:SS.mmm，由代码生成
  description: string;
  subjects: string[];
  actions: string[];
  setting: string;
  visibleText: string[];
  framing: "extreme-wide" | "wide" | "medium" | "close-up" | "extreme-close-up" | "detail" | "screen" | "unknown";
  qualityNotes: string[];
  uncertainties: string[];
  confidence: number;
  previewPath: string;
}
```

`description`、`subjects`、`actions` 和 `setting` 只能描述画面可见内容。无法确认的文字、身份、地点或动作写入 `uncertainties` 或留空，不得补全猜测。模型使用 JSON Schema、`think: false` 和 `temperature: 0`；返回的 `sampleIndex` 必须与批次索引一一对应，否则整批自动修复一次，仍失败则把该素材标记为错误。

## 持久化格式

默认目录：

```text
~/.videox/archives/<jobId>/
├── manifest.json
├── summary.md
├── items/
│   └── <itemId>.json
└── frames/
    └── <itemId>/
        └── sample-0001-000000500.jpg
```

`manifest.json` 是机器消费入口，schema ID 固定为 `videox.chatcut.material-archive.v1`，包含：

- job、来源文件夹、生成时间、模型和采样策略；
- `visualCoverage: "sampled"`、`audioAnalyzed: false`、`transcriptIncluded: false`；
- 每个素材的原文件名、绝对路径、种类、时长、拍摄时间、文件指纹、内容标识、逐素材 JSON 路径、样本数、状态和错误；
- 整体素材数、成功数、失败数和总样本数。

逐素材 JSON 保存完整 `VisualObservation[]` 和生成依据。`summary.md` 是可读入口，先声明证据边界，再按素材列出元数据和时间线表格。Markdown 中的竖线、换行和反斜杠必须转义，时间戳必须可直接复制到剪辑时间线。

帧与 JSON 都位于 `~/.videox`，不写入用户素材文件夹。所有 JSON 与 Markdown 使用临时文件、`fsync` 和原子 rename，避免中断产生半文件。

## Job 状态

`Job` 增加可选字段：

```ts
interface ArchiveProgress {
  status: "queued" | "analyzing" | "ready" | "partial" | "failed";
  schemaId: "videox.chatcut.material-archive.v1";
  completedItems: number;
  totalItems: number;
  completedSamples: number;
  totalSamples: number;
  manifestPath?: string;
  summaryPath?: string;
  itemErrors?: Array<{ itemId: string; originalName: string; error: string }>;
  error?: string;
}
```

生成过程中每完成一个素材就保存 job。单个素材失败不会停止其他素材；存在成功和失败时最终为 `partial`，全部失败为 `failed`，全部成功为 `ready`。

## 错误与恢复

- 预览抽取失败：逐素材记录 FFmpeg 错误，继续后续素材。
- Ollama 未运行或模型缺失：不启动档案任务，返回现有安装引导。
- 模型请求默认允许 300 秒；本机临时超时或请求失败自动重试一次。schema 无效则修复一次；仍失败时立即把素材名和错误写入 job 的 `itemErrors`，并在最终 manifest 中保留。
- 进程中断：已原子写入的逐素材 JSON 可复用；残留临时文件不作为有效结果。
- 原文件指纹或采样版本变化：只重做对应素材，不复用旧结果。
- 档案生成不改变 `selected`、建议名或审核事务。

## ChatCut 读取约定

ChatCut 优先读取 `manifest.json`，按 `items[].analysisPath` 加载逐素材时间线。它可直接使用 `timestampSeconds` 定位原素材，也可打开 `previewPath` 人工核对。ChatCut 必须把档案内容视为视觉观察证据，而不是故事事实；故事任务、选材原因、旁白和剪辑方法仍由 ChatCut 结合用户目标和音频上下文判断。

## 验收标准

- 单元测试证明采样规则、120 帧上限、时间格式、schema 校验、批次索引完整性、原子写入和 Markdown 转义。
- MCP 工具列表仍严格等于五个，且没有 apply/undo。
- `detailLevel: "chatcut"` 能后台启动、持久化进度、完成后给出两个可读路径，并能复用已完成素材。
- `npm test`、`npm run typecheck`、`npm run build`、`npm run test:e2e` 全部通过。
- 对 `/Users/jasonzhang/Desktop/dji-pocket3` 的 28 个顶层视频生成完整档案，原文件名、大小和修改时间前后一致。
- 从该目录复制的临时样本完成审核 HTTP apply/undo 后 SHA-256 与原件一致。
- Hermes 安全冒烟验证仍只发现五个工具，档案路径能从工具结果读取。
