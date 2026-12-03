import { describe, expect, it } from "vitest";
import { packageName } from "./index.js";

describe("shared", () => {
  it("exposes its package name", () => {
    expect(packageName).toBe("@clms/shared");
  });
});
