import { describe, expect, it } from "vitest";

import { assertDirectChild, sanitizeFilenameStem } from "./paths.js";

describe("path safety", () => {
  it("accepts only direct children", () => {
    expect(assertDirectChild("/tmp/media", "/tmp/media/a.mov")).toBe("/tmp/media/a.mov");
    expect(() => assertDirectChild("/tmp/media", "/tmp/media/nested/a.mov")).toThrow("direct child");
  });

  it("removes unsafe filename characters without removing Chinese", () => {
    expect(sanitizeFilenameStem("  云居寺:上午 / 01  ")).toBe("云居寺_上午_01");
  });
});
