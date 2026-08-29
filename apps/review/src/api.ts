export interface SetupView {
  ffmpegReady: boolean;
  ffprobeReady: boolean;
  ollama: {
    serviceReady: boolean;
    modelReady: boolean;
    model: string;
    guidance?: string;
  };
  guidance: string[];
}

export interface ReviewItem {
  id: string;
  originalName: string;
  proposedName?: string;
  selected: boolean;
  kind: "image" | "video";
  previewUrls: string[];
  confidence?: number;
  error?: string;
}

export interface ReviewJob {
  id: string;
  status: "scanned" | "analyzing" | "ready" | "applied" | "failed";
  revision: number;
  items: ReviewItem[];
  transactionId?: string;
  error?: string;
}

export interface JobEdit {
  id: string;
  selected: boolean;
  proposedName?: string;
}

export interface MutationResult {
  job: ReviewJob;
  revision: number;
  transactionId: string;
  transactionStatus: string;
}

export interface PullUpdate {
  status: string;
  completed?: number;
  total?: number;
}

export interface ReviewApi {
  getSetup(): Promise<SetupView>;
  getJob(): Promise<ReviewJob>;
  patchJob(revision: number, items: JobEdit[]): Promise<ReviewJob>;
  apply(revision: number): Promise<MutationResult>;
  undo(transactionId: string, revision: number): Promise<MutationResult>;
  pullModel(): Promise<PullUpdate[]>;
}

interface ServerItem extends Omit<ReviewItem, "previewUrls" | "confidence"> {
  previewPaths: string[];
  analysis?: { confidence: number };
}

interface ServerJob extends Omit<ReviewJob, "items"> {
  items: ServerItem[];
}

export class ReviewApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "ReviewApiError";
  }
}

function mapJob(job: ServerJob, token: string): ReviewJob {
  return {
    ...job,
    items: job.items.map((item) => ({
      id: item.id,
      originalName: item.originalName,
      proposedName: item.proposedName,
      selected: item.selected,
      kind: item.kind,
      error: item.error,
      confidence: item.analysis?.confidence,
      previewUrls: item.previewPaths.map((_preview, index) =>
        `/api/jobs/${encodeURIComponent(job.id)}/previews/${encodeURIComponent(item.id)}/${index}?token=${encodeURIComponent(token)}`),
    })),
  };
}

export function createReviewApi(location: Pick<Location, "search"> = window.location): ReviewApi {
  const parameters = new URLSearchParams(location.search);
  const jobId = parameters.get("job");
  const token = parameters.get("token");
  if (!jobId || !token) throw new Error("审核链接缺少 job 或 token");

  const request = async <T>(url: string, init: RequestInit = {}): Promise<T> => {
    const response = await fetch(url, {
      ...init,
      headers: {
        ...(init.body ? { "content-type": "application/json" } : {}),
        Authorization: `Bearer ${token}`,
        ...init.headers,
      },
    });
    const payload = await response.json().catch(() => ({})) as { error?: string } & T;
    if (!response.ok) throw new ReviewApiError(payload.error ?? `HTTP ${response.status}`, response.status);
    return payload;
  };

  return {
    getSetup: () => request<SetupView>("/api/setup"),
    getJob: async () => mapJob(await request<ServerJob>(`/api/jobs/${encodeURIComponent(jobId)}`), token),
    patchJob: async (revision, items) => mapJob(await request<ServerJob>(`/api/jobs/${encodeURIComponent(jobId)}`, {
      method: "PATCH",
      body: JSON.stringify({ revision, items }),
    }), token),
    apply: async (revision) => {
      const result = await request<Omit<MutationResult, "job"> & { job: ServerJob }>(`/api/jobs/${encodeURIComponent(jobId)}/apply`, {
        method: "POST",
        body: JSON.stringify({ revision, confirmed: true }),
      });
      return { ...result, job: mapJob(result.job, token) };
    },
    undo: async (transactionId, revision) => {
      const result = await request<Omit<MutationResult, "job"> & { job: ServerJob }>(`/api/transactions/${encodeURIComponent(transactionId)}/undo`, {
        method: "POST",
        body: JSON.stringify({ revision, confirmed: true }),
      });
      return { ...result, job: mapJob(result.job, token) };
    },
    pullModel: async () => {
      const result = await request<{ progress: PullUpdate[] }>("/api/setup/pull-model", {
        method: "POST",
        body: JSON.stringify({ jobId }),
      });
      return result.progress;
    },
  };
}
