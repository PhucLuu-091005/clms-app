import { describe, expect, it } from "vitest";
import { packageName } from "./index.js";

describe("checker-c", () => {
  it("exposes its package name", () => {
    expect(packageName).toBe("@clms/checker-c");
  });
});
