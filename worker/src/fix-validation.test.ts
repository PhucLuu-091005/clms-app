import { describe, expect, it, vi } from "vitest";
import { gateFix, validateFix, type Fix } from "./fix-validation.ts";

const NOW = Date.parse("2026-12-03T01:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();
const R = 6_371_008.8;
// Degrees of latitude for a north move of `m` metres along a meridian.
const north = (m: number) => ((m / R) * 180) / Math.PI;

const FIX: Fix = { device_id: "phone-child-a", lat: 10.7721, lon: 106.6578, recorded_at: iso(NOW - 1000) };
const ctx = { deviceId: "phone-child-a", now: NOW };

describe("validateFix", () => {
  it("accepts a fresh fix for the right device", () => {
    expect(validateFix(FIX, ctx)).toEqual({ ok: true });
  });

  it.each([
    ["no fix", null],
    ["lat null", { ...FIX, lat: null }],
    ["lon missing", { ...FIX, lon: undefined }],
    ["lat NaN", { ...FIX, lat: Number.NaN }],
    ["lon Infinity", { ...FIX, lon: Number.POSITIVE_INFINITY }],
    ["lat as text", { ...FIX, lat: "10.77" }],
    ["time missing", { ...FIX, recorded_at: undefined }],
    ["time not parseable", { ...FIX, recorded_at: "yesterday" }],
  ])("NULL: %s", (_name, fix) => {
    expect(validateFix(fix, ctx)).toEqual({ ok: false, reason: "NULL" });
  });

  it.each([
    ["lat > 90", { ...FIX, lat: 90.0001 }],
    ["lat < -90", { ...FIX, lat: -90.0001 }],
    ["lon > 180", { ...FIX, lon: 180.0001 }],
    ["lon < -180", { ...FIX, lon: -180.0001 }],
  ])("RANGE: %s", (_name, fix) => {
    expect(validateFix(fix, ctx)).toEqual({ ok: false, reason: "RANGE" });
  });

  it("accepts the range limits", () => {
    expect(validateFix({ ...FIX, lat: 90, lon: -180 }, ctx)).toEqual({ ok: true });
    expect(validateFix({ ...FIX, lat: -90, lon: 180 }, ctx)).toEqual({ ok: true });
  });

  it("DEVICE: another device id", () => {
    expect(validateFix({ ...FIX, device_id: "wrong-phone-child-a" }, ctx)).toEqual({ ok: false, reason: "DEVICE" });
    expect(validateFix({ ...FIX, device_id: undefined }, ctx)).toEqual({ ok: false, reason: "DEVICE" });
  });

  it("matches the device id without case", () => {
    expect(validateFix({ ...FIX, device_id: "Phone-Child-A" }, ctx)).toEqual({ ok: true });
  });

  it("STALE: older than 60 s; exactly 60 s is still valid", () => {
    expect(validateFix({ ...FIX, recorded_at: iso(NOW - 60_000) }, ctx)).toEqual({ ok: true });
    expect(validateFix({ ...FIX, recorded_at: iso(NOW - 60_001) }, ctx)).toEqual({ ok: false, reason: "STALE" });
  });

  it("STALE: older than the previous accepted fix", () => {
    const previous = { ...FIX, recorded_at: iso(NOW - 1000) };
    const older = { ...FIX, recorded_at: iso(NOW - 2000) };
    expect(validateFix(older, { ...ctx, previous })).toEqual({ ok: false, reason: "STALE" });
  });

  it("FUTURE: more than 5 s ahead; exactly +5 s is still valid", () => {
    expect(validateFix({ ...FIX, recorded_at: iso(NOW + 5000) }, ctx)).toEqual({ ok: true });
    expect(validateFix({ ...FIX, recorded_at: iso(NOW + 5001) }, ctx)).toEqual({ ok: false, reason: "FUTURE" });
  });

  it("STALE when the clock is not a number, so a bad caller fails closed", () => {
    expect(validateFix(FIX, { ...ctx, now: Number.NaN })).toEqual({ ok: false, reason: "STALE" });
    expect(validateFix(FIX, { deviceId: "phone-child-a" } as typeof ctx)).toEqual({ ok: false, reason: "STALE" });
  });

  describe("JUMP", () => {
    const previous: Fix = { device_id: "phone-child-a", lat: 0, lon: 0, recorded_at: iso(NOW - 10_000) };
    const at = (lat: number, ms: number) => ({ ...previous, lat, recorded_at: iso(ms) });

    it("exactly 55 m/s is valid", () => {
      expect(validateFix(at(north(550), NOW), { ...ctx, previous })).toEqual({ ok: true });
    });

    it("faster than 55 m/s is a JUMP", () => {
      expect(validateFix(at(north(551), NOW), { ...ctx, previous })).toEqual({ ok: false, reason: "JUMP" });
    });

    it("dt = 0 with a move is a JUMP", () => {
      expect(validateFix(at(north(1), NOW - 10_000), { ...ctx, previous })).toEqual({ ok: false, reason: "JUMP" });
    });

    it("the same fix again is valid", () => {
      expect(validateFix({ ...previous }, { ...ctx, previous })).toEqual({ ok: true });
    });

    it("the gps-cloud jump fault (+0.05° in 5 s) is a JUMP", () => {
      const prev = { ...FIX, recorded_at: iso(NOW - 5000) };
      expect(validateFix({ ...FIX, lat: FIX.lat + 0.05, recorded_at: iso(NOW) }, { ...ctx, previous: prev })).toEqual({
        ok: false,
        reason: "JUMP",
      });
    });
  });

  it("checks in the order NULL, RANGE, DEVICE, STALE, FUTURE, JUMP", () => {
    const bad = { device_id: "x", lat: 200, lon: 0, recorded_at: iso(NOW - 120_000) };
    expect(validateFix({ ...bad, lat: null }, ctx)).toEqual({ ok: false, reason: "NULL" });
    expect(validateFix(bad, ctx)).toEqual({ ok: false, reason: "RANGE" });
    expect(validateFix({ ...bad, lat: 0 }, ctx)).toEqual({ ok: false, reason: "DEVICE" });
    expect(validateFix({ ...bad, lat: 0, device_id: "phone-child-a" }, ctx)).toEqual({ ok: false, reason: "STALE" });
  });
});

describe("gateFix", () => {
  it("passes an OK response with a valid fix", () => {
    expect(gateFix({ status: "OK", fix: FIX }, ctx)).toEqual({ ok: true, fix: FIX });
  });

  it.each(["TIMEOUT", "UPSTREAM_ERROR", "BAD_RESPONSE", "NOT_FOUND", "CIRCUIT_OPEN"])(
    "a %s adapter status gives UNKNOWN",
    (status) => {
      expect(gateFix({ status }, ctx)).toEqual({ ok: false, decision: { result: "UNKNOWN", reason: `GPS_${status}` } });
    },
  );

  it("a missing adapter response gives UNKNOWN", () => {
    for (const response of [undefined, null]) {
      expect(gateFix(response, ctx)).toEqual({ ok: false, decision: { result: "UNKNOWN", reason: "GPS_BAD_RESPONSE" } });
    }
  });

  const previous = { ...FIX, recorded_at: iso(NOW - 5000) };
  it.each([
    ["NULL", { ...FIX, lat: null }, undefined],
    ["RANGE", { ...FIX, lat: 91 }, undefined],
    ["DEVICE", { ...FIX, device_id: "wrong-phone-child-a" }, undefined],
    ["STALE", { ...FIX, recorded_at: iso(NOW - 61_000) }, undefined],
    ["FUTURE", { ...FIX, recorded_at: iso(NOW + 6000) }, undefined],
    ["JUMP", { ...FIX, lat: FIX.lat + 0.05, recorded_at: iso(NOW) }, previous],
  ])("AC5: a %s fix gives UNKNOWN and never reaches the checkers", (reason, fix, prev) => {
    const checker = vi.fn();
    const gate = gateFix({ status: "OK", fix }, { ...ctx, previous: prev });
    if (gate.ok) checker(gate.fix);
    expect(gate).toEqual({ ok: false, decision: { result: "UNKNOWN", reason: `FIX_${reason}` } });
    expect(checker).not.toHaveBeenCalled();
  });
});
