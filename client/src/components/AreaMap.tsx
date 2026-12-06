import type { Area, Point } from "@clms/shared";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { useEffect, useRef, type CSSProperties } from "react";
import type { Draft } from "../dashboard";

const START: L.LatLngTuple = [10.7721, 106.6602];
const SAVED = { color: "#346538", weight: 2, fillOpacity: 0.12 };
const DRAFT = { color: "#956400", weight: 2, dashArray: "6 4", fillOpacity: 0.08 };
const CHILD = "#1f6c9f";
const JUMP_ZOOM = 17;

// The legend reuses the map styles, so a swatch cannot drift from what the map draws.
const LEGEND: Array<[string, string]> = [
  ["Vùng an toàn đã lưu", "saved"],
  ["Vùng đang vẽ, chưa lưu", "draft"],
  ["Điểm đã chọn", "point"],
  ["Vị trí của bé", "here"],
  ["Vị trí cũ (quá 60 giây)", "here stale"],
];
const SWATCH: Record<string, CSSProperties> = {
  saved: { borderColor: SAVED.color, background: "rgb(52 101 56 / 0.12)" },
  draft: { borderColor: DRAFT.color, borderStyle: "dashed", background: "rgb(149 100 0 / 0.08)" },
  point: { borderColor: DRAFT.color, background: DRAFT.color },
  here: { borderColor: CHILD, background: CHILD },
};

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
    for (const p of draft.points) L.circleMarker(latLng(p), { ...DRAFT, radius: 4 }).addTo(g);
    // AC5: an old fix stays visible but dimmed, so the parent never reads it as the child's current place.
    if (fix)
      L.circleMarker(latLng(fix), { radius: 8, color: CHILD, opacity: stale ? 0.4 : 1, fillOpacity: stale ? 0.2 : 0.8 })
        .bindTooltip(childName, { permanent: true, direction: "top", offset: [0, -8], className: "child-tip" })
        .addTo(g);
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
          aria-label={`Về vị trí của ${childName}`}
          onClick={() => fix && map.current?.setView(latLng(fix), Math.max(map.current.getZoom(), JUMP_ZOOM))}
        >
          Về vị trí của bé
        </button>
      </div>
      <ul className="legend" aria-label="Chú thích bản đồ">
        {LEGEND.map(([text, kind]) => (
          <li key={kind}>
            <span className={`swatch ${kind}`} style={SWATCH[kind.split(" ")[0]!]} aria-hidden="true" />
            {text}
          </li>
        ))}
      </ul>
      <button
        type="button"
        className="secondary"
        onClick={() => {
          const c = map.current?.getCenter().wrap();
          if (c) pick.current({ lat: c.lat, lon: c.lng });
        }}
      >
        Chọn điểm giữa bản đồ
      </button>
    </>
  );
}
