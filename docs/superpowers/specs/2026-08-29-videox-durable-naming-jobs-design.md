# videoX 持久化后台命名任务设计

**日期：** 2026-08-29

**状态：** 方向已确认，规格待用户复核

## 1. 目标

把当前同步执行的批量命名分析改造成可观察、可停止、可恢复的本地后台任务。用户在 Hermes 发起分析后，应立即获得本地处理页面；页面持续显示逐文件进度、缩略图、建议名和错误，而不是占住一次 MCP 调用直到整批结束。

本迭代解决批量命名体验，不改变 videoX 的文件系统授权模型，不扩展扫描范围，也不修改 ChatCut 素材档案的证据边界。

## 2. 实测暴露的问题

2026-08-29 对一个包含 164 个顶层媒体文件的真实目录进行只读分析时，观察到以下问题：

- `videox_analyze_job` 同步等待整批分析，Hermes 在 300 秒后超时，但底层 Node 任务仍继续运行。
- 命名 job 只在整批开始和全部结束时保存。分析期间磁盘已存在 62 个逐素材预览目录、186 张缩略图，但 job 仍记录 0 个预览路径、0 个建议名和 0 个错误。
- 审核页只在首次加载时读取一次 job，不轮询，因此页面显示 164 个空项目，无法反映实际进度。
- 固定 30 秒 Ollama 超时对三帧视频过短；一次观察快照中，54 个已完成请求只有 37 个成功，17 个因 30 秒超时失败。
- 用户无法从页面停止命名分析。重复调用分析会等待同一 job lock，造成新的 MCP 超时，但不会提供更清晰的状态。
- Hermes 或 videoX 进程中断后，job 可能永久停留在 `analyzing`，已经完成的内存结果无法复用。

这些结果说明小目录端到端通过不能代表大批量任务可用。下一迭代的完成标准必须包含运行中可观察性、停止和进程重启后的恢复。

## 3. 不变的安全边界

- Hermes MCP 仍严格只有五个非破坏性工具，不增加 apply、undo 或 cancel MCP 工具。
- 只扫描用户指定文件夹的顶层，不递归、不跟随软链接。
- 视频命名分析仍抽取 15%、50%、85% 三张代表帧。
- 所有视觉请求仍只发送到 `127.0.0.1:11434` 的本机 Ollama `qwen3.5:4b`。
- 分析、停止、恢复和重试都不移动、删除、覆盖或改名原媒体。
- 真正改名和撤销仍只能从绑定 `127.0.0.1` 的 token 审核页触发，并继续要求当前 revision 与 `confirmed: true`。
- 自动化 apply/undo 验证只使用生成或复制到临时目录的素材，不对真实素材执行改名测试。
- Hermes 主仓库保持不修改。

## 4. 方案选择

### 4.1 不采用：同步循环内增加保存

在现有 `analyzeJob` 循环中逐文件保存，能让刷新后的页面看到部分结果，但 MCP 调用仍会超时，停止和进程恢复仍不可靠。这只能修复表象。

### 4.2 采用：进程内持久化后台任务

复用 ChatCut 素材档案已经验证的后台编排模式，为命名分析增加独立 runner、逐文件原子持久化、幂等启动、停止和恢复。它不需要新守护进程或外部数据库，符合本地 V1 的复杂度边界。

### 4.3 暂不采用：独立队列服务

单独的常驻 worker 和数据库队列能提供更强隔离，但会引入安装、升级、进程监督和数据迁移负担。只有在进程内 runner 无法满足可靠性时才重新评估。

## 5. Job 与逐素材状态

命名 job 状态扩展为：

```ts
type JobStatus =
  | "scanned"
  | "queued"
  | "analyzing"
  | "stopping"
  | "stopped"
  | "interrupted"
  | "ready"
  | "partial"
  | "applied"
  | "failed";
```

每个 `MediaItem` 增加独立分析状态：

```ts
type ItemAnalysisStatus =
  | "pending"
  | "extracting"
  | "analyzing"
  | "ready"
  | "failed";

interface ItemProgress {
  status: ItemAnalysisStatus;
  attemptCount: number;
  startedAt?: string;
  completedAt?: string;
  elapsedMs?: number;
  errorCode?: string;
  error?: string;
}
```

Job 保存聚合进度：

```ts
interface NamingProgress {
  totalItems: number;
  completedItems: number;
  successfulItems: number;
  failedItems: number;
  currentItemId?: string;
  startedAt?: string;
  updatedAt: string;
  stoppedAt?: string;
}
```

聚合字段由逐素材状态确定性计算，不能依赖仅存在于内存的计数器。页面和 `videox_job_status` 读取同一份持久化状态。

## 6. 后台 runner

`videox_analyze_job` 的默认 `naming` 模式改为启动或恢复后台 runner，并在 1 秒内返回：

```json
{
  "jobId": "...",
  "status": "queued",
  "revision": 2,
  "progress": {
    "completedItems": 0,
    "totalItems": 164,
    "successfulItems": 0,
    "failedItems": 0
  },
  "reviewUrl": "http://127.0.0.1:47831/?job=...&token=..."
}
```

现有 `videox_review_job` 继续可独立返回审核 URL。分析结果中附带相同类型的 token URL，只是减少 Hermes 用户为打开处理页所需的第二次交互，不增加 MCP 工具。

服务维护 `jobId -> runner` 注册表：

- 相同 job 重复启动时返回现有 runner 状态，不创建第二个循环。
- 每个 job 同时最多一个命名 runner。
- 不同 job 默认也不并行调用 Ollama；本机模型当前只有一个推理槽，并发只会增加排队和超时。
- runner 错误必须写入 job，不能成为未观察的 Promise rejection。

## 7. 逐文件原子持久化

每个文件按以下步骤执行：

1. 将 item 标记为 `extracting`，保存 job。
2. 探测元数据并生成预览。
3. 立即保存 `previewPaths`，使页面在模型分析前就能显示缩略图。
4. 将 item 标记为 `analyzing`，保存 job。
5. 调用 Ollama，验证结构化结果并生成建议名。
6. 将 item 标记为 `ready` 或 `failed`，保存分析、建议名或分类错误。
7. 原子更新 job 聚合进度，再处理下一个 item。

所有保存继续使用临时文件、`fsync` 和原子 rename。分析过程中页面禁止编辑建议名和应用改名，避免进度 revision 与用户编辑发生竞争。job 到达 `ready` 或 `partial` 后才进入可编辑审核状态。

## 8. 停止与恢复

本地 token 页面增加幂等 HTTP 动作：

```text
POST /api/jobs/:jobId/stop
POST /api/jobs/:jobId/resume
POST /api/jobs/:jobId/retry-failed
```

这些动作只控制分析，不触碰原媒体，因此不增加 MCP 破坏能力。它们仍要求有效的 job token，并只接受 loopback Host。

停止采用温和策略：

1. 请求后立即把 job 标记为 `stopping`。
2. 当前 FFmpeg 或 Ollama 请求完成或达到超时后不再领取下一项。
3. job 进入 `stopped`，已完成结果全部保留。

恢复时仅处理以下 item：

- `pending`；
- 进程中断时遗留的 `extracting` 或 `analyzing`；
- 用户明确选择重试的 `failed`。

`ready` item 只有在来源 fingerprint、模型、提示词版本或预览策略版本变化时才重做。进程启动时发现持久化状态为 `analyzing` 但没有活跃 runner，应改为 `interrupted`，等待用户在页面或再次调用分析时恢复，不能静默自动消耗资源。

旧版 job 若存在预览缓存但没有 `previewPaths`，可按 `jobId/itemId` 重建有效预览路径；没有持久化模型结果的 item 仍需重新分析。

## 9. Ollama 超时与性能策略

命名分析使用与输入规模匹配的超时：

- 单图默认 45 秒；
- 三帧视频默认 90 秒；
- HTTP 超时不自动立即重试，直接持久化为可重试错误；
- 只有连接在请求真正开始前失败时允许一次快速重试；
- 结构化输出修复最多一次，并单独计入 `attemptCount`。

第一阶段保持 Ollama 并发为 1。可以并行准备下一个文件的 FFmpeg 预览，但必须限制为单个前瞻任务，防止大量临时帧占用磁盘。命名预览仍保留三帧；是否把 1280 像素边长下调，需要先用固定样本比较命名质量和耗时，不能只为速度直接降低证据质量。

页面显示最近 20 个文件的平均耗时与粗略 ETA。ETA 必须标注为估算，且在失败率或媒体类型变化时动态更新。

## 10. 处理与审核页面

同一个 token 页面承担两个阶段：

### 处理中

- 每 1–2 秒轮询 job；首版不引入 SSE。
- 显示完成、成功、失败、剩余、当前文件和 ETA。
- 已生成缩略图立即可见。
- 成功 item 显示建议名，失败 item 显示错误分类。
- 提供“停止分析”；`stopped` 或 `interrupted` 时提供“继续分析”。
- 不显示可操作的改名确认栏。

### 审核中

- `ready` 显示全部成功建议。
- `partial` 显示成功项并默认取消选择失败项，同时提供“只重试失败项”。
- 只有用户编辑、选择和确认后，现有 apply/undo 安全流程才启用。
- 页面继续使用 token、revision 和 `confirmed: true` 保护文件系统变更。

轮询获得更新时保留页面筛选和滚动位置。任务进入终态后停止轮询。

## 11. MCP 返回契约

工具数量和名称保持不变：

- `videox_analyze_job`：幂等启动或恢复，快速返回后台状态和处理页 URL。
- `videox_job_status`：返回持久化 `NamingProgress`、当前 item 摘要和错误计数。
- `videox_review_job`：在任意 job 状态返回 token 页面 URL。
- `videox_scan_folder` 与 `videox_setup_status`：保持现有行为。

MCP 状态响应不返回 base64 预览、审核 token 之外的秘密或完整视觉分析正文。页面通过受 token 保护的 loopback HTTP API读取详情。

## 12. 错误语义

至少记录以下稳定错误码：

- `preview_extract_failed`
- `ollama_unavailable`
- `ollama_timeout`
- `ollama_http_error`
- `analysis_schema_invalid`
- `source_changed`
- `source_unreadable`

单项失败不终止整批。全部成功为 `ready`，成功与失败并存为 `partial`，全部失败为 `failed`。停止为 `stopped`，异常进程终止后的遗留任务为 `interrupted`。

## 13. 测试与验收

自动化测试必须先证明失败，再驱动实现。至少覆盖：

- MCP 启动命名分析在 1 秒内返回，而 fake analyzer 仍在后台阻塞。
- 每完成一个 item，新的 service 实例都能从 job 文件读到相同进度、预览和结果。
- 进程中断后只恢复未完成 item，不重复调用已成功 item。
- 重复启动同一 job 不产生第二个 runner。
- 停止请求完成当前 item 后进入 `stopped`，恢复后从下一项继续。
- 固定 30 秒以上的 fake 视频分析不会被图片超时策略错误中断。
- HTTP 超时不会形成无限或立即重试循环。
- React 页面在轮询后逐步显示缩略图、成功数、失败数和终态审核栏。
- `partial` job 只能应用成功且通过验证的选中项。
- 旧版卡在 `analyzing` 的 job 被识别为 `interrupted`。
- Hermes MCP 工具列表仍严格为五个且没有 apply/undo。
- 现有 apply/undo、指纹校验、loopback、token、revision 和 `confirmed` 测试全部继续通过。

端到端测试使用生成的临时图片/视频和可控 fake Ollama，包含至少 20 个混合素材，以验证进度多次持久化、停止和恢复。真实目录只进行读取、分析和前后 fingerprint 审计；真实 apply/undo 仍只在复制素材上验证。

## 14. 完成标准

- Hermes 发起分析后 1 秒内获得处理页 URL，调用不再因整批耗时触发 300 秒超时。
- 页面在首个素材完成后 2 秒内显示持久化缩略图和计数。
- 用户能从页面停止任务；重新打开 Hermes 后能选择继续，已成功素材不重复分析。
- 任意时刻进程退出都不会让已完成结果只存在于内存。
- 超时文件被准确分类并可单独重试，不强迫整批重跑。
- 164 个素材的任务具有可观察进度；是否全部成功不作为可靠性的替代指标。
- 所有自动化、构建、Hermes 五工具检查和临时素材安全闭环通过。
- Hermes 主仓库和真实用户素材保持不修改。

## 15. 实施边界

本设计完成用户复核后，再编写独立实施计划。计划应分为状态契约、后台 runner、停止/恢复、HTTP/MCP 契约、React 处理页、超时策略、迁移与端到端验收等可独立测试的任务。当前文档不代表这些能力已经实现。
