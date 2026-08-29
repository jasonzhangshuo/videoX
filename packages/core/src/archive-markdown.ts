import {
  MaterialArchiveManifestSchema,
  MaterialItemArchiveSchema,
  type MaterialArchiveManifest,
  type MaterialItemArchive,
  type VisualObservation,
} from "./material-archive.js";

function cell(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll("|", "\\|")
    .replace(/[\r\n]+/g, " ")
    .trim() || "—";
}

function list(values: string[]): string {
  return cell(values.join("、"));
}

function observationRow(observation: VisualObservation): string {
  return [
    observation.timestamp,
    observation.description,
    observation.subjects.join("、"),
    observation.actions.join("、"),
    observation.setting,
    observation.visibleText.join("、"),
    observation.framing,
    observation.qualityNotes.join("、"),
    observation.uncertainties.join("、"),
    observation.confidence.toFixed(2),
    observation.previewPath,
  ].map(cell).join(" | ");
}

export function renderMaterialArchiveMarkdown(
  manifestValue: MaterialArchiveManifest,
  itemValues: MaterialItemArchive[],
): string {
  const manifest = MaterialArchiveManifestSchema.parse(manifestValue);
  const itemArchives = itemValues.map((item) => MaterialItemArchiveSchema.parse(item));
  const itemsById = new Map(itemArchives.map((item) => [item.itemId, item]));
  const lines = [
    "# videoX ChatCut 素材档案",
    "",
    `- Schema：${manifest.schemaId}`,
    `- 来源文件夹：${manifest.sourceFolder}`,
    `- 生成时间：${manifest.generatedAt}`,
    `- 模型：${manifest.model}`,
    "- 视觉覆盖：密集代表性采样，不是逐帧穷举",
    "- 音频分析：否",
    "- 语音转录：否",
    "- 证据边界：以下内容只描述采样画面中可观察的视觉事实；人物身份、精确地点、故事意义、旁白和剪辑结论需由 ChatCut 结合其他证据判断。",
    "",
    `共 ${manifest.itemCount} 个素材，成功 ${manifest.successfulItemCount} 个，失败 ${manifest.failedItemCount} 个，视觉采样点 ${manifest.totalSampleCount} 个。`,
    "",
  ];

  for (const manifestItem of manifest.items) {
    lines.push(`## ${cell(manifestItem.originalName)}`, "");
    lines.push(`- 原路径：${cell(manifestItem.sourcePath)}`);
    lines.push(`- 类型：${manifestItem.kind}`);
    if (manifestItem.durationSeconds !== undefined) lines.push(`- 时长：${manifestItem.durationSeconds.toFixed(3)} 秒`);
    lines.push(`- 拍摄时间：${manifestItem.capturedAt}`);
    lines.push(`- 状态：${manifestItem.status}`);
    if (manifestItem.analysisPath) lines.push(`- 逐素材 JSON：${cell(manifestItem.analysisPath)}`);
    if (manifestItem.error) lines.push(`- 错误：${cell(manifestItem.error)}`);
    lines.push("");

    const archive = itemsById.get(manifestItem.itemId);
    if (!archive) continue;
    lines.push("| 时间 | 画面 | 主体 | 动作 | 环境 | 可见文字 | 构图 | 画质备注 | 不确定性 | 置信度 | 预览帧 |", "|---|---|---|---|---|---|---|---|---|---:|---|");
    for (const observation of archive.observations) lines.push(`| ${observationRow(observation)} |`);
    lines.push("");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

export const markdownCell = cell;
export const markdownList = list;
