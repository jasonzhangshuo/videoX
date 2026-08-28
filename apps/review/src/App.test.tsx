// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { App } from "./App.js";
import type { JobEdit, MutationResult, PullUpdate, ReviewApi, ReviewJob, SetupView } from "./api.js";

afterEach(cleanup);

function readyJob(): ReviewJob {
  return {
    id: "job-1",
    status: "ready",
    revision: 2,
    items: [
      {
        id: "image-1",
        originalName: "IMG_0241.JPG",
        proposedName: "20260829_海边日落_a1b2c3d4.jpg",
        selected: true,
        kind: "image",
        previewUrls: ["/preview-image.jpg"],
        confidence: 0.91,
      },
      {
        id: "video-1",
        originalName: "DJI_0188.MOV",
        proposedName: "20260829_云居寺清晨_f3e4d5c6.mov",
        selected: true,
        kind: "video",
        previewUrls: ["/frame-1.jpg", "/frame-2.jpg", "/frame-3.jpg"],
        confidence: 0.88,
      },
    ],
  };
}

function readySetup(): SetupView {
  return {
    ffmpegReady: true,
    ffprobeReady: true,
    ollama: { serviceReady: true, modelReady: true, model: "qwen3.5:4b" },
    guidance: [],
  };
}

function fakeApi(overrides: Partial<ReviewApi> = {}): ReviewApi {
  return {
    getSetup: vi.fn(async () => readySetup()),
    getJob: vi.fn(async () => readyJob()),
    patchJob: vi.fn(async (_revision: number, items: JobEdit[]): Promise<ReviewJob> => ({ ...readyJob(), revision: 3, items: readyJob().items.map((item) => ({ ...item, ...(items.find((edit) => edit.id === item.id) ?? {}) })) })),
    apply: vi.fn(async (): Promise<MutationResult> => ({ job: { ...readyJob(), status: "applied", revision: 3, transactionId: "tx-1" }, revision: 3, transactionId: "tx-1", transactionStatus: "applied" })),
    undo: vi.fn(async (): Promise<MutationResult> => ({ job: { ...readyJob(), revision: 4 }, revision: 4, transactionId: "tx-1", transactionStatus: "undone" })),
    pullModel: vi.fn(async (): Promise<PullUpdate[]> => [{ status: "pulling manifest" }, { status: "success", completed: 10, total: 10 }]),
    ...overrides,
  };
}

describe("review confirmation experience", () => {
  it("keeps apply disabled until the user confirms valid selected proposals", async () => {
    const user = userEvent.setup();
    render(<App api={fakeApi()} />);
    const apply = await screen.findByRole("button", { name: /应用 2 个文件名/ });
    expect(apply).toBeDisabled();

    await user.click(screen.getByRole("checkbox", { name: /我确认/ }));

    expect(apply).toBeEnabled();
  });

  it("persists proposal edits and per-file selection", async () => {
    const user = userEvent.setup();
    const api = fakeApi();
    render(<App api={api} />);
    const input = await screen.findByDisplayValue("20260829_海边日落_a1b2c3d4.jpg");

    await user.clear(input);
    await user.type(input, "20260829_新的标题_a1b2c3d4.jpg");
    await user.tab();
    await user.click(screen.getByRole("checkbox", { name: /选择 DJI_0188.MOV/ }));

    await waitFor(() => expect(api.patchJob).toHaveBeenCalled());
    expect(screen.getByRole("button", { name: /应用 1 个文件名/ })).toBeDisabled();
  });

  it("shows conflicts and model pull progress", async () => {
    const user = userEvent.setup();
    const job = readyJob();
    job.items[1]!.proposedName = job.items[0]!.proposedName;
    const setup = readySetup();
    setup.ollama.modelReady = false;
    const api = fakeApi({ getJob: vi.fn(async () => job), getSetup: vi.fn(async () => setup) });
    render(<App api={api} />);

    expect(await screen.findAllByText(/文件名重复/)).toHaveLength(2);
    await user.click(screen.getByRole("button", { name: /下载 qwen3.5:4b/ }));
    expect(await screen.findByText(/success/)).toBeInTheDocument();
  });

  it("shows apply success and surfaces undo refusal", async () => {
    const user = userEvent.setup();
    const api = fakeApi({ undo: vi.fn(async () => { throw new Error("目标文件已被外部修改，无法撤销"); }) });
    render(<App api={api} />);
    await screen.findByText("2 个文件待审核");
    await user.click(screen.getByRole("checkbox", { name: /我确认/ }));
    await user.click(screen.getByRole("button", { name: /应用 2 个文件名/ }));
    expect(await screen.findByText("已完成 2 个文件改名")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "撤销本次改名" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("目标文件已被外部修改");
  });
});
