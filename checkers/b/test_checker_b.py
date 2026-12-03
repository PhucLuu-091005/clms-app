import math
import unittest

from checker_b import BadRequest, R, decide, validate

LAT, LON = 10.7721, 106.6602


def north(lat, metres):
    return lat + math.degrees(metres / R)


def circle(radius, lat=LAT, lon=LON):
    return {"kind": "circle", "center": {"lat": lat, "lon": lon}, "radius_m": radius}


def square(lat=LAT, lon=LON, side=100):
    dlat = math.degrees(side / R)
    dlon = dlat / math.cos(math.radians(lat))
    return {
        "kind": "quad",
        "corners": [
            {"lat": lat, "lon": lon},
            {"lat": lat, "lon": lon + dlon},
            {"lat": lat + dlat, "lon": lon + dlon},
            {"lat": lat + dlat, "lon": lon},
        ],
    }


class CircleBoundaryTest(unittest.TestCase):
    def inside(self, metres):
        return decide({"lat": north(LAT, metres), "lon": LON}, circle(10))

    def test_on_the_radius_is_inside(self):
        self.assertTrue(self.inside(10))

    def test_within_band_is_inside(self):
        self.assertTrue(self.inside(10.005))

    def test_beyond_half_metre_is_outside(self):
        self.assertFalse(self.inside(10.6))

    def test_uses_mean_latitude_at_60n(self):
        # 1 m inside a 5 km circle at bearing 45; centre-latitude cos would say OUTSIDE.
        point = {"lat": 60.20167402, "lon": 25.00236923}
        self.assertTrue(decide(point, circle(5000, 60.1699, 24.9384)))


class QuadBoundaryTest(unittest.TestCase):
    def setUp(self):
        self.quad = square()
        self.c = self.quad["corners"]

    def test_vertex_is_inside(self):
        self.assertTrue(decide(self.c[2], self.quad))

    def test_edge_midpoint_is_inside(self):
        mid = {"lat": (self.c[1]["lat"] + self.c[2]["lat"]) / 2, "lon": self.c[1]["lon"]}
        self.assertTrue(decide(mid, self.quad))

    def test_just_outside_edge_within_band_is_inside(self):
        point = {"lat": north(self.c[2]["lat"], 0.005), "lon": (self.c[2]["lon"] + self.c[3]["lon"]) / 2}
        self.assertTrue(decide(point, self.quad))

    def test_more_than_half_metre_outside_edge_is_outside(self):
        point = {"lat": north(self.c[2]["lat"], 0.6), "lon": (self.c[2]["lon"] + self.c[3]["lon"]) / 2}
        self.assertFalse(decide(point, self.quad))

    def test_either_orientation_is_inside(self):
        centre = {"lat": north(LAT, 50), "lon": self.c[0]["lon"] + (self.c[1]["lon"] - self.c[0]["lon"]) / 2}
        reversed_quad = {"kind": "quad", "corners": self.c[::-1]}
        self.assertTrue(decide(centre, self.quad))
        self.assertTrue(decide(centre, reversed_quad))


class DegenerateQuadTest(unittest.TestCase):
    def request(self, corners):
        return {
            "request_id": "d", "spec_version": 1,
            "point": {"lat": LAT, "lon": LON},
            "area": {"kind": "quad", "corners": corners},
        }

    def test_duplicate_corners_rejected(self):
        c = square()["corners"]
        with self.assertRaises(BadRequest):
            validate(self.request([c[0], c[1], c[2], dict(c[1])]))

    def test_collinear_corners_rejected(self):
        c = square()["corners"]
        mid = {"lat": c[0]["lat"], "lon": (c[0]["lon"] + c[1]["lon"]) / 2}
        with self.assertRaises(BadRequest):
            validate(self.request([c[0], mid, c[1], c[2]]))

    def test_valid_quad_accepted(self):
        validate(self.request(square()["corners"]))


if __name__ == "__main__":
    unittest.main()
