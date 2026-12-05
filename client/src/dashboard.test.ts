import type { Alert, ChildStatus } from "@clms/shared";
import { describe, expect, it } from "vitest";
import { addPoint, areaError, buildArea, effectiveStatus, formatTime, mergeAlert, type Draft } from "./dashboard";

const P = (lat: number, lon: number) => ({ lat, lon });

describe("area draft (D6-9)", () => {
  it("a circle keeps the last click as its centre", () => {
    let d: Draft = { kind: "circle", points: [] };
    d = addPoint(addPoint(d, P(1, 1)), P(2, 2));
    expect(d.points).toEqual([P(2, 2)]);
  });

  it("a quad takes 4 corners in order and ignores a 5th click", () => {
    let d: Draft = { kind: "quad", points: [] };
    for (const p of [P(1, 1), P(1, 2), P(2, 2), P(2, 1), P(9, 9)]) d = addPoint(d, p);
    expect(d.points).toEqual([P(1, 1), P(1, 2), P(2, 2), P(2, 1)]);
  });

  it.each([
    ["10", 10],
    ["5000", 5000],
    [" 450 ", 450],
  ])("builds a circle with radius %s", (text, radius_m) => {
    expect(buildArea({ kind: "circle", points: [P(10, 106)] }, text)).toEqual({ kind: "circle", center: P(10, 106), radius_m });
  });

  it.each(["9", "5001", "", "abc", "Infinity"])("refuses radius %j", (text) => {
    expect(buildArea({ kind: "circle", points: [P(10, 106)] }, text)).toBe("Bán kính phải từ 10 đến 5000 m");
  });

  it("refuses a circle without a centre and a quad without 4 corners", () => {
    expect(buildArea({ kind: "circle", points: [] }, "100")).toBe("Bấm lên bản đồ để chọn tâm");
    expect(buildArea({ kind: "quad", points: [P(1, 1), P(1, 2), P(2, 2)] }, "")).toBe("Bấm đủ 4 góc trên bản đồ");
  });

  it("builds a quad from 4 corners", () => {
    const corners = [P(1, 1), P(1, 2), P(2, 2), P(2, 1)];
    expect(buildArea({ kind: "quad", points: corners }, "")).toEqual({ kind: "quad", corners });
  });

  it("maps every server reason to Vietnamese and a 400 without a reason to a generic text", () => {
    expect(areaError({ reason: "QUAD_SELF_CROSSING" })).toBe("Các cạnh của tứ giác không được cắt nhau");
    expect(areaError(undefined)).toBe("Vùng không hợp lệ, hãy vẽ lại");
    expect(areaError({ reason: "SOMETHING_NEW" })).toBe("Vùng không hợp lệ, hãy vẽ lại");
  });
});

describe("effectiveStatus (D6-3, SAF-1)", () => {
  const base: ChildStatus = {
    monitoring_enabled: true,
    decision: "INSIDE",
    decided_at: "2026-12-05T08:00:00.000Z",
    fix: P(10, 106),
    fix_recorded_at: "2026-12-05T08:00:00.000Z",
    fix_age_s: 3,
    stale: false,
    reason: null,
  };

  it("ages the fix by the seconds since the status was asked for, rounded up", () => {
    expect(effectiveStatus(base, 1000, 1000 + 7000)).toMatchObject({ decision: "INSIDE", age: 10, stale: false });
    expect(effectiveStatus(base, 1000, 1000 + 7100)).toMatchObject({ age: 11 });
  });

  it("turns INSIDE into UNKNOWN once the aged fix passes 60 s, even with no new push", () => {
    expect(effectiveStatus(base, 0, 57_000)).toMatchObject({ decision: "INSIDE", age: 60, stale: false });
    expect(effectiveStatus(base, 0, 57_001)).toMatchObject({ decision: "UNKNOWN", age: 61, stale: true, reason: "STALE_FIX" });
    expect(effectiveStatus({ ...base, decision: "OUTSIDE" }, 0, 58_000).decision).toBe("UNKNOWN");
  });

  it("is UNKNOWN without a status, without a decision, and when the server says stale", () => {
    expect(effectiveStatus(undefined, 0, 0)).toMatchObject({ decision: "UNKNOWN", age: null, stale: true, fix: null });
    expect(effectiveStatus({ ...base, decision: null }, 0, 0).decision).toBe("UNKNOWN");
    expect(effectiveStatus({ ...base, stale: true }, 0, 0)).toMatchObject({ decision: "UNKNOWN", stale: true });
  });

  it("SAF-1: is UNKNOWN with MONITORING_OFF when the client knows monitoring is off", () => {
    expect(effectiveStatus(base, 0, 0, false)).toMatchObject({ decision: "UNKNOWN", reason: "MONITORING_OFF" });
    expect(effectiveStatus(base, 0, 0, true).decision).toBe("INSIDE");
    expect(effectiveStatus(base, 0, 0, undefined).decision).toBe("INSIDE");
  });

  it("keeps the server reason, GPS_UNAVAILABLE included, after ageing", () => {
    const gps = { ...base, decision: "UNKNOWN" as const, reason: "GPS_UNAVAILABLE" as const };
    expect(effectiveStatus(gps, 0, 120_000).reason).toBe("GPS_UNAVAILABLE");
  });
});

describe("mergeAlert (D6-7)", () => {
  const a: Alert = {
    id: "a1",
    child_id: "c1",
    type: "OUT_OF_AREA",
    status: "PENDING",
    created_at: "2026-12-05T08:00:00.000Z",
    delivered_at: null,
    acked_at: null,
  };
  const delivered = { ...a, status: "DELIVERED" as const, delivered_at: "2026-12-05T08:00:01.000Z" };
  const acked = { ...delivered, status: "ACKED" as const, acked_at: "2026-12-05T08:00:09.000Z" };
  const cancelled = { ...a, status: "CANCELLED" as const };

  it("keeps the furthest status: PENDING < DELIVERED < ACKED", () => {
    expect(mergeAlert(undefined, a)).toBe(a);
    expect(mergeAlert(a, delivered)).toBe(delivered);
    expect(mergeAlert(acked, delivered)).toBe(acked);
    expect(mergeAlert(delivered, a)).toBe(delivered);
  });

  it("treats CANCELLED as final", () => {
    expect(mergeAlert(a, cancelled)).toBe(cancelled);
    expect(mergeAlert(cancelled, delivered)).toBe(cancelled);
  });

  it("ignores alert:new for an id held with a status other than PENDING", () => {
    expect(mergeAlert(cancelled, a)).toBe(cancelled);
    expect(mergeAlert(delivered, a)).toBe(delivered);
    expect(mergeAlert(acked, a)).toBe(acked);
  });
});

describe("formatTime (D6-12)", () => {
  it("shows local dd/MM HH:mm:ss, or a dash", () => {
    expect(formatTime(new Date(2026, 11, 3, 8, 5, 9).toISOString())).toBe("03/12 08:05:09");
    expect(formatTime(null)).toBe("—");
  });
});
