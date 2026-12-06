import type { Area, Point } from "@clms/shared";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { useEffect, useRef, type CSSProperties } from "react";
import type { Draft } from "../dashboard";

const START: L.LatLngTuple = [10.7721, 106.6602];
const SAVED: L.PathOptions = { color: "#346538", weight: 2, opacity: 1, fillOpacity: 0.12 };
const DRAFT: L.PathOptions = { color: "#956400", weight: 2, opacity: 1, dashArray: "6 4", fillOpacity: 0.08 };
const POINT: L.CircleMarkerOptions = { color: "#956400", weight: 2, opacity: 1, fillOpacity: 1, radius: 4 };
const HERE: L.CircleMarkerOptions = { color: "#1f6c9f", weight: 3, opacity: 1, fillOpacity: 0.8, radius: 8 };
// AC5: an old fix stays visible but dimmed, so the parent never reads it as the child's current place.
const OLD: L.CircleMarkerOptions = { ...HERE, opacity: 0.4, fillOpacity: 0.2 };
const JUMP_ZOOM = 17;

const LEGEND: Array<[string, L.PathOptions]> = [
  ["Vùng an toàn đã lưu", SAVED],
  ["Vùng đang vẽ, chưa lưu", DRAFT],
  ["Điểm đã chọn", POINT],
  ["Vị trí của bé", HERE],
  ["Vị trí cũ (quá 60 giây)", OLD],
];

const fade = (color: string, alpha: number) => `color-mix(in srgb, ${color} ${alpha * 100}%, transparent)`;
const swatch = (s: L.PathOptions): CSSProperties => ({
  borderColor: fade(s.color!, s.opacity!),
  borderStyle: s.dashArray ? "dashed" : "solid",
  background: fade(s.color!, s.fillOpacity!),
});

interface Props {
  label: string;
  childName: string;
  area: Area | null;
  draft: Draft;
  radius: number;
  fix: Point | null;
  stale: boolean;
  onPick: (p: Point) => void;
}

const latLng = (p: Point): L.LatLngTuple => [p.lat, p.lon];

function shape(area: Area, style: L.PathOptions): L.Layer {
  return area.kind === "circle"
    ? L.circle(latLng(area.center), { ...style, radius: area.radius_m })
    : L.polygon(area.corners.map(latLng), style);
}

export function AreaMap({ label, childName, area, draft, radius, fix, stale, onPick }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const map = useRef<L.Map | null>(null);
  const layers = useRef<L.LayerGroup | null>(null);
  const pick = useRef(onPick);
  pick.current = onPick;

  useEffect(() => {
    const m = L.map(box.current!).setView(START, 15);
    // D7-3: OSM France HOT, because some ISP resolvers block tile.openstreetmap.org and CARTO now needs an API key.
    // The CSP in nginx allows this host.
    L.tileLayer("https://{s}.tile.openstreetmap.fr/hot/{z}/{x}/{y}.png", {
      maxZoom: 19,
      subdomains: "abc",
      attribution:
        '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors, tiles: <a href="https://www.hotosm.org/">Humanitarian OSM Team</a>, hosted by <a href="https://openstreetmap.fr/">OSM France</a>',
    }).addTo(m);
    layers.current = L.layerGroup().addTo(m);
    // wrap(): a click on a world copy east of 180 must still send a longitude the server accepts.
    m.on("click", (e) => {
      const p = e.latlng.wrap();
      pick.current({ lat: p.lat, lon: p.lng });
    });
    map.current = m;
    return () => {
      m.remove();
      map.current = null;
    };
  }, []);

  useEffect(() => {
    if (area) map.current?.fitBounds(area.kind === "circle" ? L.latLng(latLng(area.center)).toBounds(area.radius_m * 2) : L.latLngBounds(area.corners.map(latLng)));
    else if (fix) map.current?.setView(latLng(fix), 16);
    // Only a new saved area or the first fix moves the view; later fixes must not pull the map away while the parent draws.
  }, [area, !!fix]);

  useEffect(() => {
    const g = layers.current!;
    g.clearLayers();
    if (area) shape(area, SAVED).addTo(g);
    const [centre] = draft.points;
    if (draft.kind === "circle" && centre && radius >= 10 && radius <= 5000) shape({ kind: "circle", center: centre, radius_m: radius }, DRAFT).addTo(g);
    if (draft.kind === "quad" && draft.points.length > 1) L.polygon(draft.points.map(latLng), DRAFT).addTo(g);
    for (const p of draft.points) L.circleMarker(latLng(p), POINT).addTo(g);
    if (fix) {
      const style = stale ? OLD : HERE;
      // textContent: Leaflet writes string content as HTML, and the name is free text from the parent.
      const tip = document.createElement("span");
      tip.textContent = childName;
      L.circleMarker(latLng(fix), style)
        .bindTooltip(tip, { permanent: true, direction: "top", offset: [0, -8], className: "child-tip", opacity: stale ? 0.4 : 0.95 })
        .addTo(g);
    }
  }, [area, draft, radius, fix, stale, childName]);

  return (
    <>
      <div className="map-wrap">
        <div ref={box} className="map" aria-label={label} />
        <button
          type="button"
          className="map-jump"
          disabled={!fix}
          title={fix ? undefined : "Chưa có vị trí"}
          aria-label={`Về vị trí của bé ${childName}`}
          onClick={() => fix && map.current?.setView(latLng(fix), Math.max(map.current.getZoom(), JUMP_ZOOM))}
        >
          Về vị trí của bé
        </button>
      </div>
      <div className="map-foot">
        <ul className="legend" aria-label="Chú thích bản đồ">
          {LEGEND.map(([text, style]) => (
            <li key={text}>
              <span className={style === POINT ? "swatch small" : "swatch"} style={swatch(style)} aria-hidden="true" />
              {text}
            </li>
          ))}
        </ul>
        <button
          type="button"
          className="secondary small"
          onClick={() => {
            const c = map.current?.getCenter().wrap();
            if (c) pick.current({ lat: c.lat, lon: c.lng });
          }}
        >
          Chọn điểm giữa bản đồ
        </button>
      </div>
    </>
  );
}
