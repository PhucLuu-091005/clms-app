// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AreaMap } from "./AreaMap";

type Call = { kind: string; args: unknown[] };
const fake = vi.hoisted(() => ({ tiles: [] as unknown[][], layers: [] as Call[], fits: [] as unknown[], views: [] as unknown[][], tips: [] as unknown[][], zoom: 15, click: null as null | ((e: unknown) => void) }));

// jsdom has no SVG or canvas renderer, so the test checks what the component asks Leaflet to draw.
vi.mock("leaflet", () => {
  const layer = (kind: string) => (...args: unknown[]) => {
    fake.layers.push({ kind, args });
    const l = { addTo: () => undefined, bindTooltip: (...t: unknown[]) => (fake.tips.push(t), l) };
    return l;
  };
  const map = {
    setView: (...args: unknown[]) => (fake.views.push(args), map),
    getZoom: () => fake.zoom,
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
const base = { label: "Bản đồ", childName: "Child A", area: null, draft: { kind: "circle" as const, points: [] }, radius: 0, fix: FIX, stale: false, onPick: () => {} };
const marker = () => fake.layers.find((l) => l.kind === "circleMarker" && (l.args[1] as { radius: number }).radius === 8)!.args[1] as { opacity: number };

afterEach(() => {
  cleanup();
  fake.layers.splice(0);
  fake.fits.splice(0);
  fake.views.splice(0);
  fake.tips.splice(0);
  fake.zoom = 15;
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

  it("names every kind of mark in a legend below the map", () => {
    render(<AreaMap {...base} />);
    const items = screen.getAllByRole("listitem").map((li) => li.textContent);
    expect(screen.getByRole("list", { name: "Chú thích bản đồ" })).toBeTruthy();
    expect(items).toEqual([
      "Vùng an toàn đã lưu",
      "Vùng đang vẽ, chưa lưu",
      "Điểm đã chọn",
      "Vị trí của bé",
      "Vị trí cũ (quá 60 giây)",
    ]);
  });

  // Leaflet writes string tooltip content with innerHTML; a child name is free text from the parent.
  it("labels the child marker with the child's name as text, never as HTML", () => {
    render(<AreaMap {...base} childName="<b>Bé</b>" />);
    const [content, opts] = fake.tips[0] as [HTMLElement, { permanent: boolean; opacity: number }];
    expect(content.textContent).toBe("<b>Bé</b>");
    expect(content.children).toHaveLength(0);
    expect(opts.permanent).toBe(true);
    expect(opts.opacity).toBeGreaterThan(0.8);
  });

  it("AC5: dims the name label with the marker when the fix is stale", () => {
    render(<AreaMap {...base} stale />);
    expect((fake.tips[0]![1] as { opacity: number }).opacity).toBeLessThanOrEqual(0.4);
  });

  it("moves the map to the child's position, closer in when the map is far out", async () => {
    render(<AreaMap {...base} />);
    fake.views.splice(0);
    await userEvent.setup().click(screen.getByRole("button", { name: "Về vị trí của bé Child A" }));
    expect(fake.views).toEqual([[[FIX.lat, FIX.lon], 17]]);
  });

  it("keeps a closer zoom when it jumps to the child's position", async () => {
    render(<AreaMap {...base} />);
    fake.views.splice(0);
    fake.zoom = 18;
    await userEvent.setup().click(screen.getByRole("button", { name: "Về vị trí của bé Child A" }));
    expect(fake.views).toEqual([[[FIX.lat, FIX.lon], 18]]);
  });

  it("disables the jump button until the child has a position", () => {
    render(<AreaMap {...base} fix={null} />);
    expect((screen.getByRole("button", { name: "Về vị trí của bé Child A" }) as HTMLButtonElement).disabled).toBe(true);
  });
});
