import { describe, expect, it } from "vitest";
import { packageName } from "./index.js";

describe("checker-a", () => {
  it("exposes its package name", () => {
    expect(packageName).toBe("@clms/checker-a");
  });
});
