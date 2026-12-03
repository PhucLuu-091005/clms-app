import { describe, expect, it } from "vitest";
import { packageName } from "./index.js";

describe("gps-adapter", () => {
  it("exposes its package name", () => {
    expect(packageName).toBe("@clms/gps-adapter");
  });
});
