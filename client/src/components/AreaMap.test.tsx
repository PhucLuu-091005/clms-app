// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AreaMap } from "./AreaMap";

type Call = { kind: string; args: unknown[] };
const fake = vi.hoisted(() => ({ tiles: [] as unknown[][], layers: [] as Call[], fits: [] as unknown[], click: null as null | ((e: unknown) => void) }));

// jsdom has no SVG or canvas renderer, so the test checks what the component asks Leaflet to draw.
vi.mock("leaflet", () => {
  const layer = (kind: string) => (...args: unknown[]) => {
    fake.layers.push({ kind, args });
    return { addTo: () => undefined };
  };
  const map = {
    setView: () => map,
    on: (_event: string, fn: (e: unknown) => void) => void (fake.click = fn),
    fitBounds: (b: unknown) => void fake.fits.push(b),
    getCenter: () => ({ wrap: () => ({ lat: 1, lng: 2 }) }),
    remove: () => undefined,
  };
  return {
    default: {
      map: () => map,
      tileLayer: (...args: unknown[]) => (fake.tiles.push(args), { addTo: () => undefined }),
      layerGroup: () => ({ addTo: () => ({ clearLayers: () => void fake.layers.splice(0) }) }),
      circleMarker: layer("circleMarker"),
      circle: layer("circle"),
      polygon: layer("polygon"),
      latLng: (p: unknown) => ({ toBounds: (m: number) => ["bounds", p, m] }),
      latLngBounds: (c: unknown) => ["bounds", c],
    },
  };
});

const FIX = { lat: 10.7721, lon: 106.6602 };
const base = { label: "Bản đồ", area: null, draft: { kind: "circle" as const, points: [] }, radius: 0, fix: FIX, stale: false, onPick: () => {} };
const marker = () => fake.layers.find((l) => l.kind === "circleMarker" && (l.args[1] as { radius: number }).radius === 8)!.args[1] as { opacity: number };

afterEach(() => {
  cleanup();
  fake.layers.splice(0);
  fake.fits.splice(0);
});

describe("AreaMap", () => {
  it("D7-3: loads OSM France HOT tiles with the OSM, HOT and OSM France attribution", () => {
    render(<AreaMap {...base} />);
    const [url, opts] = fake.tiles[0] as [string, { attribution: string; subdomains: string }];
    expect(url).toBe("https://{s}.tile.openstreetmap.fr/hot/{z}/{x}/{y}.png");
    expect(opts.subdomains).toBe("abc");
    expect(opts.attribution).toMatch(/OpenStreetMap<\/a> contributors, tiles: <a [^>]+>Humanitarian OSM Team<\/a>, hosted by <a [^>]+>OSM France<\/a>/);
  });

  it("AC5: dims the child marker when the fix is stale", () => {
    const { rerender } = render(<AreaMap {...base} />);
    expect(marker().opacity).toBe(1);
    rerender(<AreaMap {...base} stale />);
    expect(marker().opacity).toBeLessThanOrEqual(0.4);
  });

  it("AC1: draws the saved circle and fits the view to it", () => {
    const area = { kind: "circle" as const, center: FIX, radius_m: 200 };
    render(<AreaMap {...base} area={area} />);
    expect(fake.layers.find((l) => l.kind === "circle")!.args).toEqual([[FIX.lat, FIX.lon], expect.objectContaining({ radius: 200 })]);
    expect(fake.fits).toEqual([["bounds", [FIX.lat, FIX.lon], 400]]);
  });

  it("sends a map click as a wrapped point, and the centre button picks the map centre", async () => {
    const onPick = vi.fn();
    render(<AreaMap {...base} onPick={onPick} />);
    fake.click!({ latlng: { wrap: () => ({ lat: 10, lng: -179.5 }) } });
    expect(onPick).toHaveBeenLastCalledWith({ lat: 10, lon: -179.5 });
    await userEvent.setup().click(screen.getByRole("button", { name: "Chọn điểm giữa bản đồ" }));
    expect(onPick).toHaveBeenLastCalledWith({ lat: 1, lon: 2 });
  });
});
