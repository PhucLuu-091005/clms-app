"""Checker B: planar projection for circles, winding number for quads (docs/checker-spec.md)."""
import math

PACKAGE_NAME = "clms-checker-b"
R = 6_371_008.8
BAND_M = 0.01


class BadRequest(ValueError):
    pass


def _plane(lat0, lon0, p):
    return (
        R * math.radians(p["lon"] - lon0) * math.cos(math.radians(lat0)),
        R * math.radians(p["lat"] - lat0),
    )


def _segment_distance(a, b):
    """Distance from the plane origin to segment a-b."""
    dx, dy = b[0] - a[0], b[1] - a[1]
    length2 = dx * dx + dy * dy
    t = 0.0 if length2 == 0 else max(0.0, min(1.0, -(a[0] * dx + a[1] * dy) / length2))
    return math.hypot(a[0] + t * dx, a[1] + t * dy)


def _winding_number(pts):
    wn = 0
    for a, b in zip(pts, pts[1:] + pts[:1]):
        cross = a[0] * b[1] - a[1] * b[0]
        if a[1] <= 0:
            if b[1] > 0 and cross > 0:
                wn += 1
        elif b[1] <= 0 and cross < 0:
            wn -= 1
    return wn


def decide(point, area):
    if area["kind"] == "circle":
        c = area["center"]
        mean_lat = (c["lat"] + point["lat"]) / 2
        dx = R * math.radians(point["lon"] - c["lon"]) * math.cos(math.radians(mean_lat))
        dy = R * math.radians(point["lat"] - c["lat"])
        return math.hypot(dx, dy) <= area["radius_m"] + BAND_M
    pts = [_plane(point["lat"], point["lon"], c) for c in area["corners"]]
    near_edge = any(_segment_distance(a, b) <= BAND_M for a, b in zip(pts, pts[1:] + pts[:1]))
    return near_edge or _winding_number(pts) != 0


def _reject(reason):
    raise BadRequest(reason)


def _is_number(v, lo, hi):
    # bool is an int in Python; the contract says it is not a number.
    return isinstance(v, (int, float)) and not isinstance(v, bool) and lo <= v <= hi


def _point(v, name):
    if not isinstance(v, dict) or not _is_number(v.get("lat"), -90, 90) or not _is_number(v.get("lon"), -180, 180):
        _reject(f"{name} must be {{lat in [-90,90], lon in [-180,180]}}")
    return {"lat": float(v["lat"]), "lon": float(v["lon"])}


def _check_not_degenerate(corners):
    lat0 = sum(c["lat"] for c in corners) / 4
    pts = [_plane(lat0, corners[0]["lon"], c) for c in corners]
    for i in range(4):
        for j in range(i + 1, 4):
            if math.dist(pts[i], pts[j]) <= BAND_M:
                _reject("degenerate quad: duplicate corners")
    for i in range(4):
        others = [n for n in range(4) if n != i]
        for j, k in ((others[0], others[1]), (others[0], others[2]), (others[1], others[2])):
            (jx, jy), (kx, ky), (ix, iy) = pts[j], pts[k], pts[i]
            if abs((kx - jx) * (iy - jy) - (ky - jy) * (ix - jx)) / math.dist(pts[j], pts[k]) <= BAND_M:
                _reject("degenerate quad: collinear corners")


def validate(req):
    """Return (request_id, point, area) or raise BadRequest."""
    if not isinstance(req, dict):
        _reject("body must be a JSON object")
    rid = req.get("request_id")
    if not isinstance(rid, str):
        _reject("request_id must be a string")
    sv = req.get("spec_version")
    if isinstance(sv, bool) or not isinstance(sv, int) or sv != 1:
        _reject("spec_version must be 1")
    point = _point(req.get("point"), "point")
    area = req.get("area")
    if not isinstance(area, dict):
        _reject("area must be an object")
    if area.get("kind") == "circle":
        if not _is_number(area.get("radius_m"), 10, 5000):
            _reject("radius_m must be a number in [10,5000]")
        return rid, point, {"kind": "circle", "center": _point(area.get("center"), "center"), "radius_m": float(area["radius_m"])}
    if area.get("kind") == "quad":
        raw = area.get("corners")
        if not isinstance(raw, list) or len(raw) != 4:
            _reject("corners must be an array of 4 points")
        corners = [_point(c, "corner") for c in raw]
        _check_not_degenerate(corners)
        return rid, point, {"kind": "quad", "corners": corners}
    _reject("area.kind must be circle or quad")
