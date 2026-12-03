# Checker spec (CM-64)

Checkers A, B and C answer one question: is a point inside an area? Three independent
implementations (FT-4) must agree on every point farther than 0.5 m from the boundary.
A checker must not import shared code. Each checker reads `docs/checker-examples.json` as data.

## Interface

The contract is [`docs/checker-openapi.yaml`](checker-openapi.yaml). `spec_version` is `1`.

- `POST /check` takes a `CheckRequest` and returns a `CheckResponse`.
- `GET /health` returns `{"status":"ok"}`.

```json
{ "request_id": "r1", "spec_version": 1,
  "point": { "lat": 10.7721, "lon": 106.6602 },
  "area": { "kind": "circle", "center": { "lat": 10.7721, "lon": 106.6602 }, "radius_m": 200 } }
```

```json
{ "request_id": "r1", "spec_version": 1, "result": "INSIDE" }
```

The response echoes `request_id` and `spec_version`. A mismatch counts as INVALID.

## Earth model

- The earth is a sphere with R = 6 371 008.8 m.
- Coordinates are degrees. Use the WGS84 numbers as spherical latitude and longitude.
- Circle: the great-circle (haversine) distance from the centre to the point is at most `radius_m` for INSIDE.
- A planar circle check must use cos of the mean latitude of the centre and the point, or the haversine formula. Cos of the centre latitude alone is wrong by more than 1 m at 60 N and 5000 m.

## Quad rule

- The four corners, in the given order, form a simple polygon (convex or concave).
- The corners may run clockwise or counter-clockwise. A point is inside when the winding number is not 0.
- Edges are straight lines in the (lon, lat) plane. A local equirectangular projection gives the same answer.
- Distance to an edge: the distance to the straight (lon, lat) segment in a local equirectangular plane, x = R * dlon * cos(lat0), y = R * dlat, with lat0 the latitude of the point.
- Do not use a great-circle point-to-line routine or another projection for a quad. At 60 N and a 5 km edge they differ by about 0.9 m and give a false INSIDE.
- An area never crosses the antimeridian or a pole. The API keeps the distance between any two corners (longest side or diagonal) at 5 km or less.
- A self-intersecting quad never reaches a checker (CM-20 rejects it).

## Boundary rule

A point on the boundary is INSIDE. "On the boundary" means within 0.01 m of it:

- Circle: `|distance - radius_m| <= 0.01`.
- Quad: the distance to the nearest edge is at most 0.01 m.

Why a band: the three algorithms differ by centimetres, so no exact test is portable.
A point 0.01 m to 0.5 m from the boundary may get different answers. The 2-of-3 voter handles that case.
A point within 0.01 m or farther than 0.5 m from the boundary must get the same answer from every checker.

## Timing

Answer within 200 ms (CM-54 section 2).

## Errors

- A request that does not match `CheckRequest` gets HTTP 400. The checker never guesses.
- A non-finite number (NaN, Infinity) gets HTTP 400. In Python, call `json.loads(body, parse_constant=...)` with a function that raises.
- `spec_version` other than 1 gets HTTP 400.
- Extra properties are ignored.
- A checker that detects a degenerate quad (duplicate or collinear corners) answers HTTP 400.
- Collinear means a corner within 0.01 m of the line through two other corners, in the local plane. CM-20 rejects such quads with the same 0.01 m tolerance, so a checker must use a tolerance of 0.01 m or less and never answer 400 on a quad the API accepts.
- Any answer that does not match `CheckResponse` counts as INVALID.

## Examples

`docs/checker-examples.json` holds 20 examples in three classes. Distance is to the boundary.

- `clear` (12): at least 5 m from the boundary.
- `near` (4): 0.5 to 2 m from the boundary, inside or outside.
- `boundary` (4): within 0.01 m of the boundary, expected INSIDE.

Each example has `id`, `kind_of_case`, `point`, `area`, `expected` and `why`.
The table below comes from the JSON. The JSON is the source of truth.

| id | area | point (lat, lon) | expected | why |
|---|---|---|---|---|
| clear-01 | circle 10.7721, 106.6602 r=10 m | 10.7721, 106.6602 | INSIDE | Point at the centre of the smallest circle. |
| clear-02 | circle 10.7721, 106.6602 r=10 m | 10.7723698, 106.6602 | OUTSIDE | 30 m north of a 10 m circle. |
| clear-03 | circle 10.7721, 106.6602 r=300 m | 10.7721, 106.66157318 | INSIDE | 150 m east of a 300 m circle centre. |
| clear-04 | circle 10.7721, 106.6602 r=300 m | 10.7676034, 106.6602 | OUTSIDE | 500 m south of a 300 m circle centre. |
| clear-05 | circle 10.7721, 106.6602 r=5000 m | 10.79098573, 106.67942449 | INSIDE | About 2970 m north-east inside the largest circle. |
| clear-06 | circle 10.7721, 106.6602 r=5000 m | 10.7721, 106.60527287 | OUTSIDE | 6000 m west of the largest circle centre. |
| clear-07 | circle 60.1699, 24.9384 r=500 m | 60.1699, 24.94201587 | INSIDE | Latitude 60 N: 200 m east needs the cos(lat) scale of longitude. |
| clear-08 | circle -33.4489, -70.6693 r=200 m | -33.45249728, -70.6693 | OUTSIDE | Southern and western hemisphere: 400 m south of a 200 m circle. |
| clear-09 | quad (10.7721, 106.6602) (10.7721, 106.66294636) (10.77389864, 106.66340408) (10.77389864, 106.66065773) | 10.77299932, 106.66180204 | INSIDE | Centre of a convex quad. |
| clear-10 | quad (10.7721, 106.6602) (10.7721, 106.66294636) (10.77389864, 106.66340408) (10.77389864, 106.66065773) | 10.77479796, 106.66180204 | OUTSIDE | 100 m north of the north edge of a convex quad. |
| clear-11 | quad (10.7721, 106.6602) (10.7721, 106.66294636) (10.77299932, 106.66157318) (10.77479796, 106.6602) | 10.77344898, 106.66139009 | OUTSIDE | Concave quad: point in the notch, inside the convex hull but outside the quad. |
| clear-12 | quad (10.77479796, 106.6602) (10.77299932, 106.66157318) (10.7721, 106.66294636) (10.7721, 106.6602) | 10.77344898, 106.66065773 | INSIDE | Clockwise concave quad: point inside the body. |
| near-01 | circle 60.1699, 24.9384 r=5000 m | 60.20167402, 25.00236923 | INSIDE | 5000 m circle at 60 N: 1 m inside at bearing 45. A planar check with cos(centre latitude) answers OUTSIDE. |
| near-02 | circle 10.7721, 106.6602 r=300 m | 10.77480695, 106.6602 | OUTSIDE | 1 m outside a 300 m circle. |
| near-03 | quad (10.7721, 106.6602) (10.7721, 106.66294636) (10.77389864, 106.66340408) (10.77389864, 106.66065773) | 10.77300259, 106.6631619 | INSIDE | 1.5 m inside the slanted east edge of a quad. |
| near-04 | quad (60.1699, 24.96551902) (60.1699, 25.0016777) (60.1788932, 25.02879672) (60.1788932, 24.9384) | 60.1788995, 24.98359836 | OUTSIDE | Quad with a 5000 m north edge at 60 N: 0.7 m north of the edge midpoint. A great-circle edge answers INSIDE. |
| boundary-01 | circle 10.7721, 106.6602 r=300 m | 10.77479796, 106.6602 | INSIDE | Exactly 300 m north of the centre along the meridian: distance equals radius. |
| boundary-02 | quad (10.7721, 106.6602) (10.7721, 106.66294636) (10.77389864, 106.66340408) (10.77389864, 106.66065773) | 10.77389864, 106.66340408 | INSIDE | Point on a quad vertex. |
| boundary-03 | quad (10.7721, 106.6602) (10.7721, 106.66294636) (10.77389864, 106.66340408) (10.77389864, 106.66065773) | 10.77299932, 106.66317522 | INSIDE | Midpoint of a slanted quad edge. |
| boundary-04 | quad (10.7721, 106.6602) (10.7721, 106.66294636) (10.77389864, 106.66294636) (10.77389864, 106.6602) | 10.77389864, 106.66157318 | INSIDE | Axis-aligned quad: point on the shared latitude line of the two north corners. |

## How a checker uses the examples

- Load `docs/checker-examples.json` in the checker test suite.
- For each example, send `{ request_id: id, spec_version: 1, point, area }` to the checker.
- Assert that `result` equals `expected`. Name the example `id` in the failure message.
- A checker must pass all 20 examples, including the 4 `boundary` examples. No example lies in the 0.01 m to 0.5 m zone where answers may differ.
- The repo test `shared/src/checker-examples.test.ts` recomputes every `expected` with a reference. Run it after any edit of the JSON.
