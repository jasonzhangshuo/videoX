import { useEffect, useMemo, useState } from "react";

import type { JobEdit, ReviewApi, ReviewItem, ReviewJob, SetupView } from "./api.js";

interface AppProps {
  api: ReviewApi;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function itemValidation(item: ReviewItem, duplicateNames: Set<string>): string | undefined {
  if (item.error) return item.error;
  if (!item.proposedName?.trim()) return "请输入新文件名";
  if (/[\u0000-\u001f\u007f/\\:*?"<>|]/.test(item.proposedName) || item.proposedName === "." || item.proposedName === "..") {
    return "文件名包含不安全字符";
  }
  if (duplicateNames.has(item.proposedName.normalize("NFC").toLocaleLowerCase("en-US"))) return "文件名重复";
  const originalExtension = item.originalName.match(/\.[^.]+$/)?.[0].toLowerCase();
  const proposedExtension = item.proposedName.match(/\.[^.]+$/)?.[0].toLowerCase();
  if (!originalExtension || originalExtension !== proposedExtension) return "扩展名必须保持不变";
  return undefined;
}

function editsFor(items: ReviewItem[]): JobEdit[] {
  return items.map(({ id, selected, proposedName }) => ({ id, selected, proposedName }));
}

export function App({ api }: AppProps) {
  const [setup, setSetup] = useState<SetupView>();
  const [job, setJob] = useState<ReviewJob>();
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [refreshRequired, setRefreshRequired] = useState(false);
  const [pullStatus, setPullStatus] = useState<string>();
  const [appliedCount, setAppliedCount] = useState(0);

  useEffect(() => {
    let active = true;
    Promise.all([api.getSetup(), api.getJob()])
      .then(([nextSetup, nextJob]) => {
        if (!active) return;
        setSetup(nextSetup);
        setJob(nextJob);
      })
      .catch((loadError) => active && setError(messageOf(loadError)));
    return () => {
      active = false;
    };
  }, [api]);

  const duplicateNames = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of job?.items ?? []) {
      if (!item.selected || !item.proposedName) continue;
      const key = item.proposedName.normalize("NFC").toLocaleLowerCase("en-US");
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return new Set([...counts].filter(([, count]) => count > 1).map(([name]) => name));
  }, [job]);

  const selectedItems = (job?.items ?? []).filter((item) => item.selected);
  const validations = new Map((job?.items ?? []).map((item) => [item.id, itemValidation(item, duplicateNames)]));
  const allSelectedValid = selectedItems.length > 0 && selectedItems.every((item) => !validations.get(item.id));

  const persist = async (nextItems: ReviewItem[]) => {
    if (!job) return;
    try {
      const persisted = await api.patchJob(job.revision, editsFor(nextItems));
      setJob(persisted);
      setError(undefined);
    } catch (patchError) {
      const message = messageOf(patchError);
      setError(message);
      if (/revision|409/i.test(message)) setRefreshRequired(true);
    }
  };

  const updateItem = (itemId: string, update: Partial<ReviewItem>, persistImmediately = false) => {
    if (!job) return;
    const nextItems = job.items.map((item) => item.id === itemId ? { ...item, ...update } : item);
    setJob({ ...job, items: nextItems });
    setConfirmed(false);
    if (persistImmediately) void persist(nextItems);
  };

  const apply = async () => {
    if (!job || !confirmed || !allSelectedValid) return;
    setBusy(true);
    setError(undefined);
    setAppliedCount(selectedItems.length);
    try {
      const result = await api.apply(job.revision);
      setJob(result.job);
      setConfirmed(false);
    } catch (applyError) {
      setError(messageOf(applyError));
    } finally {
      setBusy(false);
    }
  };

  const undo = async () => {
    if (!job?.transactionId) return;
    setBusy(true);
    setError(undefined);
    try {
      const result = await api.undo(job.transactionId, job.revision);
      setJob(result.job);
      setAppliedCount(0);
    } catch (undoError) {
      setError(messageOf(undoError));
    } finally {
      setBusy(false);
    }
  };

  const pullModel = async () => {
    setBusy(true);
    setError(undefined);
    setPullStatus("准备下载");
    try {
      const progress = await api.pullModel();
      setPullStatus(progress.at(-1)?.status ?? "完成");
      setSetup(await api.getSetup());
    } catch (pullError) {
      setError(messageOf(pullError));
    } finally {
      setBusy(false);
    }
  };

  if (!setup || !job) {
    return <main className="loading"><p>{error ?? "正在加载审核任务…"}</p></main>;
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">videoX</div>
        <h1>审核文件名</h1>
        <div className="setup-summary" aria-label="环境状态">
          <span className={setup.ffmpegReady && setup.ffprobeReady ? "ready-dot" : "error-dot"} />
          FFmpeg {setup.ffmpegReady && setup.ffprobeReady ? "已就绪" : "未就绪"}
          <span aria-hidden="true">·</span>
          Ollama {setup.ollama.model} {setup.ollama.modelReady ? "已就绪" : "未就绪"}
        </div>
      </header>

      <main className="content">
        {refreshRequired && <div className="refresh-banner" role="alert">任务版本已更新，请刷新页面后继续。</div>}
        {error && <div className="error-banner" role="alert">{error}</div>}

        {(!setup.ffmpegReady || !setup.ffprobeReady || !setup.ollama.serviceReady || !setup.ollama.modelReady) && (
          <section className="setup-panel" aria-labelledby="setup-title">
            <div>
              <h2 id="setup-title">完成本地环境设置</h2>
              {setup.guidance.map((guidance) => <p key={guidance}>{guidance}</p>)}
              {pullStatus && <p className="pull-status">模型下载状态：{pullStatus}</p>}
            </div>
            {setup.ollama.serviceReady && !setup.ollama.modelReady && (
              <button type="button" className="secondary-button" onClick={() => void pullModel()} disabled={busy}>
                下载 {setup.ollama.model}
              </button>
            )}
          </section>
        )}

        {job.status === "applied" ? (
          <section className="transaction-result" aria-labelledby="transaction-title">
            <div className="success-mark" aria-hidden="true">✓</div>
            <div>
              <h2 id="transaction-title">已完成 {appliedCount || selectedItems.length} 个文件改名</h2>
              <p>事务记录已保留，可安全撤销本批次。</p>
            </div>
            <button type="button" className="secondary-button" onClick={() => void undo()} disabled={busy}>撤销本次改名</button>
          </section>
        ) : (
          <>
            <section className="review-heading">
              <h2>{selectedItems.length} 个文件待审核</h2>
              <p>确认或修改建议的文件名，然后在页面底部明确应用。</p>
            </section>

            <section className="media-list" aria-label="媒体文件审核列表">
              {job.items.map((item) => {
                const validation = validations.get(item.id);
                return (
                  <article className={`media-row ${!item.selected ? "is-deselected" : ""}`} key={item.id}>
                    <label className="select-control">
                      <input
                        type="checkbox"
                        checked={item.selected}
                        aria-label={`选择 ${item.originalName}`}
                        onChange={(event) => updateItem(item.id, { selected: event.target.checked }, true)}
                      />
                    </label>
                    <div className={`previews ${item.kind === "video" ? "contact-strip" : "single-preview"}`}>
                      {item.previewUrls.map((url, index) => (
                        <img key={url} src={url} alt={`${item.originalName} 预览 ${index + 1}`} />
                      ))}
                    </div>
                    <div className="file-meta">
                      <span className="field-label">原文件名</span>
                      <strong>{item.originalName}</strong>
                      <span className="kind-label">{item.kind === "video" ? "视频 · 3 帧预览" : "图片"}</span>
                    </div>
                    <div className="proposal-field">
                      <label htmlFor={`proposal-${item.id}`}>新文件名</label>
                      <input
                        id={`proposal-${item.id}`}
                        value={item.proposedName ?? ""}
                        onChange={(event) => updateItem(item.id, { proposedName: event.target.value })}
                        onBlur={() => void persist(job.items)}
                        aria-invalid={Boolean(validation)}
                        disabled={!item.selected}
                      />
                      <span className={validation ? "validation-error" : "validation-ok"}>
                        {validation ?? "文件名格式有效"}
                      </span>
                    </div>
                    <div className="confidence">
                      <span className="field-label">置信度</span>
                      <strong>{item.confidence === undefined ? "—" : `${Math.round(item.confidence * 100)}%`}</strong>
                    </div>
                  </article>
                );
              })}
            </section>
          </>
        )}
      </main>

      {job.status !== "applied" && (
        <footer className="confirmation-bar">
          <label>
            <input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
            <span>我确认应用 {selectedItems.length} 个文件名</span>
          </label>
          <button
            type="button"
            className="primary-button"
            disabled={!confirmed || !allSelectedValid || busy || refreshRequired}
            onClick={() => void apply()}
          >
            应用 {selectedItems.length} 个文件名
          </button>
        </footer>
      )}
    </div>
  );
}
