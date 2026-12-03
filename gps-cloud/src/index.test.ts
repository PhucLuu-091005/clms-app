import { describe, expect, it } from "vitest";
import { packageName } from "./index.js";

describe("gps-cloud", () => {
  it("exposes its package name", () => {
    expect(packageName).toBe("@clms/gps-cloud");
  });
});
