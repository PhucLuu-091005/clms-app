import json
import math
import time
import unittest
from pathlib import Path

from fastapi.testclient import TestClient

from checker_b import R
from checker_b_app import app

EXAMPLES = json.loads((Path(__file__).resolve().parents[2] / "docs" / "checker-examples.json").read_text())
client = TestClient(app)

VALID = {
    "request_id": "r1", "spec_version": 1,
    "point": {"lat": 10.7721, "lon": 106.6602},
    "area": {"kind": "circle", "center": {"lat": 10.7721, "lon": 106.6602}, "radius_m": 200},
}


def post(body):
    return client.post("/check", content=body if isinstance(body, (bytes, str)) else json.dumps(body))


def variant(**changes):
    return {**VALID, **changes}


class ExamplesTest(unittest.TestCase):
    def test_all_examples(self):
        self.assertEqual(len(EXAMPLES), 20)
        for ex in EXAMPLES:
            with self.subTest(id=ex["id"]):
                body = {"request_id": ex["id"], "spec_version": 1, "point": ex["point"], "area": ex["area"]}
                start = time.perf_counter()
                res = post(body)
                elapsed = time.perf_counter() - start
                self.assertEqual(res.status_code, 200, ex["id"])
                self.assertEqual(res.json(), {"request_id": ex["id"], "spec_version": 1, "result": ex["expected"]}, ex["id"])
                self.assertLess(elapsed, 0.2, ex["id"])


class HealthTest(unittest.TestCase):
    def test_health(self):
        res = client.get("/health")
        self.assertEqual((res.status_code, res.json()), (200, {"status": "ok"}))


class RejectionTest(unittest.TestCase):
    def assert_bad_request(self, body):
        res = post(body)
        self.assertEqual(res.status_code, 400, body)
        self.assertEqual(res.json()["error"], "BAD_REQUEST")
        self.assertTrue(res.json()["reason"])

    def test_non_json(self):
        self.assert_bad_request(b"not json")
        self.assert_bad_request(b"\xff\xfe")

    def test_deeply_nested_json(self):
        self.assert_bad_request(b"[" * 8000)

    def test_non_finite_literals(self):
        for literal in ("NaN", "Infinity", "-Infinity"):
            self.assert_bad_request(json.dumps(VALID).replace("10.7721", literal, 1))

    def test_overflowing_number(self):
        self.assert_bad_request(json.dumps(VALID).replace("200", "1e999"))

    def test_schema_mismatch(self):
        self.assert_bad_request([1, 2])
        self.assert_bad_request({k: v for k, v in VALID.items() if k != "area"})
        self.assert_bad_request(variant(request_id=5))
        self.assert_bad_request(variant(point={"lat": 91, "lon": 0}))
        self.assert_bad_request(variant(point={"lat": 0, "lon": 181}))
        self.assert_bad_request(variant(point={"lat": "1", "lon": 0}))
        self.assert_bad_request(variant(area={**VALID["area"], "radius_m": 5}))
        self.assert_bad_request(variant(area={**VALID["area"], "radius_m": 5001}))
        self.assert_bad_request(variant(area={"kind": "polygon"}))
        self.assert_bad_request(variant(area={"kind": "quad", "corners": VALID["area"]["center"]}))

    def test_bool_is_not_a_number(self):
        self.assert_bad_request(variant(point={"lat": True, "lon": 0}))
        self.assert_bad_request(variant(area={**VALID["area"], "radius_m": True}))
        self.assert_bad_request(variant(spec_version=True))

    def test_spec_version(self):
        self.assert_bad_request(variant(spec_version=2))
        self.assert_bad_request(variant(spec_version="1"))

    def test_degenerate_quad(self):
        c = {"lat": 10.7721, "lon": 106.6602}
        e = {"lat": 10.7721, "lon": 106.6612}
        n = {"lat": 10.7731, "lon": 106.6612}
        self.assert_bad_request(variant(area={"kind": "quad", "corners": [c, e, n, dict(n)]}))
        mid = {"lat": 10.7721, "lon": 106.6607}
        self.assert_bad_request(variant(area={"kind": "quad", "corners": [c, mid, e, n]}))

    def test_collinear_tolerance_is_0_01_m(self):
        def quad_with_corner_off_line(metres):
            dlon = math.degrees(100 / R) / math.cos(math.radians(10.7721))
            corners = [
                {"lat": 10.7721, "lon": 106.6602},
                {"lat": 10.7721 + math.degrees(metres / R), "lon": 106.6602 + dlon / 2},
                {"lat": 10.7721, "lon": 106.6602 + dlon},
                {"lat": 10.7721 + math.degrees(100 / R), "lon": 106.6602 + dlon / 2},
            ]
            return post(variant(area={"kind": "quad", "corners": corners}))

        self.assertEqual(quad_with_corner_off_line(0.02).status_code, 200)
        self.assertEqual(quad_with_corner_off_line(0.005).status_code, 400)

    def test_body_over_16_kb(self):
        res = post(json.dumps(variant(request_id="x" * 17000)))
        self.assertEqual(res.status_code, 413)
        self.assertNotIn("INSIDE", res.text)

    def test_body_at_limit_is_read(self):
        body = json.dumps(variant(request_id="x" * 100)).encode()
        self.assertEqual(post(body.ljust(16384)).status_code, 200)

    def test_rejected_request_never_says_inside(self):
        res = post(variant(spec_version=2))
        self.assertNotIn("INSIDE", res.text)

    def test_extra_properties_ignored(self):
        res = post(variant(extra=1, point={**VALID["point"], "alt": 3}))
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.json(), {"request_id": "r1", "spec_version": 1, "result": "INSIDE"})


if __name__ == "__main__":
    unittest.main()
