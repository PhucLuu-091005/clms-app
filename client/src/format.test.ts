import { describe, expect, it } from "vitest";
import { formatCoordinates } from "./format";

describe("formatCoordinates", () => {
  it("prints latitude and longitude with 5 decimals", () => {
    expect(formatCoordinates(10.77689, 106.70081)).toBe("10.77689, 106.70081");
  });

  it("pads short decimals", () => {
    expect(formatCoordinates(10.5, 106)).toBe("10.50000, 106.00000");
  });
});
