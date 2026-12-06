import json
import os
import socketserver
import tempfile
import threading
import unittest
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

from watch import PENDING_SQL, SESSIONS_SQL, Docker, Watchdog

TOKEN = "internal-token-internal-token-0123456789"
SESSION = "11111111-1111-4111-8111-111111111111"
CHILD = "00000000-0000-4000-8000-0000000000a2"


class Stub:
    """One HTTP server for every fake endpoint: path -> (status, body); records each request."""

    def __init__(self):
        self.routes = {}
        self.requests = []
        stub = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def handle_one(self):
                length = int(self.headers.get("content-length") or 0)
                body = self.rfile.read(length) if length else b""
                stub.requests.append((self.command, self.path, dict(self.headers), body))
                status, payload = stub.routes.get(self.path, (404, {"error": "NOT_FOUND"}))
                data = json.dumps(payload).encode()
                self.send_response(status)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            do_GET = do_POST = handle_one

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def posts(self, path):
        return [json.loads(r[3]) for r in self.requests if r[0] == "POST" and r[1] == path]

    def close(self):
        self.server.shutdown()
        self.server.server_close()


class FakeDocker:
    def __init__(self, containers):
        self.list = containers
        self.calls = []
        self.fail = False
        self.broken = set()

    def containers(self, project):
        self.calls.append(("list", project))
        if self.fail:
            raise RuntimeError("docker down")
        return self.list

    def unpause(self, cid):
        self.calls.append(("unpause", cid))

    def restart(self, cid):
        if cid in self.broken:
            raise RuntimeError(f"no such container {cid}")
        self.calls.append(("restart", cid))
        self.on_restart()

    def on_restart(self):
        pass

    def restarted(self):
        return [c[1] for c in self.calls if c[0] == "restart"]


def container(service, state="running", labelled=True, project="clms-test"):
    labels = {"com.docker.compose.service": service, "com.docker.compose.project": project}
    if labelled:
        labels["clms.watchdog"] = "restart"
    return {"Id": f"id-{service}", "State": state, "Labels": labels}


SERVICES = ["worker-1", "worker-2", "notifier-1", "notifier-2", "gps-adapter-1", "gps-adapter-2"]


class WatchdogTest(unittest.TestCase):
    def setUp(self):
        self.stub = Stub()
        self.addCleanup(self.stub.close)
        for name in SERVICES:
            self.stub.routes[f"/{name}/health"] = (200, {"status": "ok"})
        self.stub.routes["/n1/internal/monitoring-fault"] = (200, {"created": 1})
        self.stub.routes["/n2/internal/monitoring-fault"] = (200, {"created": 1})
        self.clock = [1000.0]
        self.sessions = []
        self.pending = []
        self.db_error = None
        self.docker = FakeDocker([container(s) for s in SERVICES])
        self.lines = []
        self.dog = Watchdog(
            query=self.query,
            docker=self.docker,
            project="clms-test",
            token=TOKEN,
            health={name: f"{self.stub.url}/{name}/health" for name in SERVICES},
            notifiers=[f"{self.stub.url}/n1", f"{self.stub.url}/n2"],
            gps_cloud=self.stub.url,
            now=lambda: self.clock[0],
            log=self.lines.append,
        )

    def query(self, sql):
        if self.db_error:
            raise self.db_error
        return {SESSIONS_SQL: self.sessions, PENDING_SQL: self.pending}[sql]

    def at(self, t):
        self.clock[0] = 1000.0 + t
        self.dog.tick()

    def faults(self):
        return self.stub.posts("/n1/internal/monitoring-fault") + self.stub.posts("/n2/internal/monitoring-fault")

    def gps_fix(self, age_s):
        at = datetime.now(timezone.utc) - timedelta(seconds=age_s)
        self.stub.routes["/devices/phone-child-a/latest"] = (200, {"device_id": "phone-child-a", "recorded_at": at.isoformat().replace("+00:00", "Z")})

    def test_a_restarts_a_service_without_a_healthy_answer_for_over_15_s_once_per_30_s(self):
        self.stub.routes["/worker-1/health"] = (503, {"status": "error"})
        for t in (0, 10, 14):
            self.at(t)
        self.assertEqual(self.docker.restarted(), [])
        self.at(16)
        self.assertEqual(self.docker.restarted(), ["id-worker-1"])
        for t in (20, 30, 44):
            self.at(t)
        self.assertEqual(self.docker.restarted(), ["id-worker-1"])
        self.at(46)
        self.assertEqual(self.docker.restarted(), ["id-worker-1", "id-worker-1"])
        self.assertTrue(any("worker-1" in line for line in self.lines))

    def test_a_a_dead_port_counts_as_unhealthy_and_a_healthy_answer_resets_the_timer(self):
        self.dog.health["worker-2"] = "http://127.0.0.1:1/health"
        self.at(0)
        self.at(16)
        self.assertEqual(self.docker.restarted(), ["id-worker-2"])
        self.stub.routes["/worker-1/health"] = (503, {})
        self.at(17)
        self.stub.routes["/worker-1/health"] = (200, {})
        self.at(20)
        self.stub.routes["/worker-1/health"] = (503, {})
        self.at(34)
        self.assertNotIn("id-worker-1", self.docker.restarted())
        self.at(36)
        self.assertIn("id-worker-1", self.docker.restarted())

    def test_a_unpauses_a_paused_container_before_the_restart(self):
        self.docker.list = [container("worker-1", state="paused"), container("worker-2")]
        self.stub.routes["/worker-1/health"] = (503, {})
        self.stub.routes["/worker-2/health"] = (503, {})
        self.at(0)
        self.at(16)
        self.assertEqual(
            [c for c in self.docker.calls if c[0] != "list"],
            [("unpause", "id-worker-1"), ("restart", "id-worker-1"), ("restart", "id-worker-2")],
        )
        self.assertIn(("list", "clms-test"), self.docker.calls)

    def test_a_r1_no_worker_healthy_raises_no_decision_before_the_restart_even_with_a_recent_decision(self):
        self.stub.routes["/worker-1/health"] = (503, {})
        self.stub.routes["/worker-2/health"] = (503, {})
        self.at(0)
        faults_at_restart = []
        self.docker.on_restart = lambda: faults_at_restart.append(len(self.faults()))
        # The last decision came after the last healthy answer, so rule b alone is still below its limit.
        self.sessions = [(SESSION, CHILD, "phone-child-a", 15.5, 5.0)]
        self.at(16)
        self.assertEqual(self.faults(), [{"reason": "NO_DECISION", "child_id": CHILD}])
        self.assertEqual(faults_at_restart, [1, 1])
        self.sessions = [(SESSION, CHILD, "phone-child-a", 21.0, 5.0)]
        self.at(18)
        self.assertEqual(len(self.faults()), 1)

    def test_a_r1_one_healthy_worker_raises_no_fault_on_the_restart_of_the_other(self):
        self.stub.routes["/worker-1/health"] = (503, {})
        self.sessions = [(SESSION, CHILD, "phone-child-a", 15.5, 5.0)]
        self.at(0)
        self.at(16)
        self.assertEqual(self.docker.restarted(), ["id-worker-1"])
        self.assertEqual(self.faults(), [])

    def test_a_skips_a_container_in_the_created_state(self):
        self.docker.list = [container("worker-1", state="created"), container("worker-2")]
        self.stub.routes["/worker-1/health"] = (503, {})
        self.stub.routes["/worker-2/health"] = (503, {})
        self.at(0)
        self.at(16)
        self.assertEqual(self.docker.restarted(), ["id-worker-2"])

    def test_a_one_failing_container_does_not_stop_the_restart_of_the_next(self):
        self.docker.broken = {"id-gps-adapter-1"}
        self.gps_fix(5)
        self.sessions = [(SESSION, CHILD, "phone-child-a", 3.0, 61.0)]
        self.at(0)
        self.at(10)
        self.assertEqual(self.docker.restarted(), ["id-gps-adapter-2"])
        self.assertTrue(any("id-gps-adapter-1" in line for line in self.lines))

    def test_a_never_restarts_a_container_without_the_label(self):
        self.docker.list = [container("worker-1", labelled=False)]
        self.stub.routes["/worker-1/health"] = (503, {})
        self.at(0)
        self.at(16)
        self.assertEqual(self.docker.restarted(), [])

    def test_b_raises_no_decision_once_per_episode_through_notifier_1_with_the_token(self):
        # R2: 20 s = lease + cycle, so a normal takeover (gap about 15-16 s) raises nothing.
        self.sessions = [(SESSION, CHILD, "phone-child-a", 19.0, 5.0)]
        self.at(0)
        self.assertEqual(self.faults(), [])
        self.sessions = [(SESSION, CHILD, "phone-child-a", 21.0, 5.0)]
        self.at(2)
        self.at(4)
        self.assertEqual(self.stub.posts("/n1/internal/monitoring-fault"), [{"reason": "NO_DECISION", "child_id": CHILD}])
        request = next(r for r in self.stub.requests if r[0] == "POST")
        headers = {k.lower(): v for k, v in request[2].items()}
        self.assertEqual(headers["x-internal-token"], TOKEN)
        self.assertEqual(headers["content-type"], "application/json")
        self.sessions = [(SESSION, CHILD, "phone-child-a", 1.0, 1.0)]
        self.at(6)
        self.sessions = [(SESSION, CHILD, "phone-child-a", 21.0, 5.0)]
        self.at(8)
        self.assertEqual(len(self.faults()), 2)

    def test_b_falls_back_to_notifier_2_and_retries_a_failed_post(self):
        self.stub.routes["/n1/internal/monitoring-fault"] = (500, {})
        self.stub.routes["/n2/internal/monitoring-fault"] = (503, {})
        self.sessions = [(SESSION, CHILD, "phone-child-a", 25.0, 5.0)]
        self.at(0)
        self.assertEqual(len(self.stub.posts("/n2/internal/monitoring-fault")), 1)
        self.stub.routes["/n2/internal/monitoring-fault"] = (200, {"created": 1})
        self.at(2)
        self.assertEqual(len(self.stub.posts("/n2/internal/monitoring-fault")), 2)
        self.at(4)
        self.assertEqual(len(self.stub.posts("/n2/internal/monitoring-fault")), 2)

    def test_b_after_both_notifiers_fail_the_other_posts_of_the_round_wait(self):
        self.stub.routes["/n1/internal/monitoring-fault"] = (500, {})
        self.stub.routes["/n2/internal/monitoring-fault"] = (500, {})
        other = "22222222-2222-4222-8222-222222222222"
        self.sessions = [(SESSION, CHILD, "phone-child-a", 25.0, 5.0), (other, CHILD, "phone-child-a", 25.0, 5.0)]
        self.at(0)
        self.assertEqual(len(self.faults()), 2)
        self.at(2)
        self.assertEqual(len(self.faults()), 4)

    def test_c_fresh_cloud_fix_with_a_stale_stored_fix_for_10_s_raises_gps_path_and_restarts_both_adapters(self):
        self.gps_fix(5)
        self.sessions = [(SESSION, CHILD, "phone-child-a", 3.0, 61.0)]
        self.at(0)
        self.at(8)
        self.assertEqual(self.faults(), [])
        self.at(10)
        self.assertEqual(self.faults(), [{"reason": "GPS_PATH", "child_id": CHILD}])
        self.assertEqual(self.docker.restarted(), ["id-gps-adapter-1", "id-gps-adapter-2"])
        self.at(12)
        self.assertEqual(len(self.faults()), 1)
        self.assertEqual(len(self.docker.restarted()), 2)

    def test_c_no_gps_fault_when_the_worker_stores_the_returned_signal_after_a_gap(self):
        self.gps_fix(1)
        self.sessions = [(SESSION, CHILD, "phone-child-a", 3.0, 120.0)]
        self.at(0)
        self.at(6)
        self.sessions = [(SESSION, CHILD, "phone-child-a", 3.0, 2.0)]
        self.at(8)
        self.sessions = [(SESSION, CHILD, "phone-child-a", 3.0, 61.0)]
        self.at(12)
        self.assertEqual(self.faults(), [])
        self.assertEqual(self.docker.restarted(), [])

    def test_c_no_gps_fault_while_no_worker_decides(self):
        self.gps_fix(5)
        self.sessions = [(SESSION, CHILD, "phone-child-a", 25.0, 61.0)]
        self.at(0)
        self.assertEqual(self.faults(), [{"reason": "NO_DECISION", "child_id": CHILD}])
        self.assertEqual(self.docker.restarted(), [])

    def test_c_no_gps_fault_when_the_cloud_fix_is_old_or_the_stored_fix_is_recent(self):
        self.gps_fix(20)
        self.sessions = [(SESSION, CHILD, "phone-child-a", 3.0, 61.0)]
        self.at(0)
        self.gps_fix(5)
        self.sessions = [(SESSION, CHILD, "phone-child-a", 3.0, 30.0)]
        self.at(2)
        self.assertEqual(self.faults(), [])
        self.assertEqual(self.docker.restarted(), [])

    def test_d_restarts_one_healthy_notifier_per_pending_alert_in_turn_and_never_loops(self):
        self.at(0)
        self.pending = [("alert-1",)]
        self.at(2)
        self.assertEqual(self.docker.restarted(), ["id-notifier-1"])
        for t in range(4, 120, 2):
            self.at(t)
        self.assertEqual(self.docker.restarted(), ["id-notifier-1"])
        self.assertTrue(any("alert-1" in line for line in self.lines))
        self.pending = [("alert-1",), ("alert-2",)]
        self.at(122)
        self.assertEqual(self.docker.restarted(), ["id-notifier-1", "id-notifier-2"])

    def test_d_restarts_only_the_unhealthy_notifier(self):
        self.stub.routes["/notifier-2/health"] = (503, {})
        self.at(0)
        self.pending = [("alert-1",)]
        self.at(2)
        self.assertEqual(self.docker.restarted(), ["id-notifier-2"])

    def test_d_ignores_alerts_already_pending_when_the_watchdog_starts(self):
        self.pending = [("alert-1",)]
        for t in range(0, 20, 2):
            self.at(t)
        self.assertEqual(self.docker.restarted(), [])

    def test_a_database_error_stops_restarts_of_db_clients_only_and_logs_one_line_per_round(self):
        self.db_error = RuntimeError("db down\nsecond line")
        for name in ("worker-1", "notifier-1", "gps-adapter-1"):
            self.stub.routes[f"/{name}/health"] = (503, {})
        self.at(0)
        self.at(16)
        self.assertEqual(self.docker.restarted(), ["id-gps-adapter-1"])
        db_lines = [line for line in self.lines if "db down" in line]
        self.assertEqual(len(db_lines), 2)
        self.assertTrue(all("\n" not in line for line in db_lines))
        self.db_error = None
        self.at(18)
        self.assertEqual(sorted(self.docker.restarted()), ["id-gps-adapter-1", "id-notifier-1", "id-worker-1"])

    def test_survives_a_docker_error_and_still_raises_faults(self):
        self.docker.fail = True
        self.stub.routes["/worker-1/health"] = (503, {})
        self.sessions = [(SESSION, CHILD, "phone-child-a", 21.0, 5.0)]
        self.at(0)
        self.at(16)
        self.assertEqual(len(self.faults()), 1)
        self.assertTrue(any("docker down" in line for line in self.lines))


class DockerClientTest(unittest.TestCase):
    def setUp(self):
        self.requests = []
        self.status = 204
        test = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def handle_one(self):
                test.requests.append((self.command, self.path))
                body = json.dumps([container("worker-1")]).encode() if self.command == "GET" else b""
                self.send_response(200 if self.command == "GET" else test.status)
                self.send_header("content-length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            do_GET = do_POST = handle_one

        class UnixServer(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
            daemon_threads = True

            def get_request(self):
                conn, _ = super().get_request()
                return conn, ("local", 0)

        folder = tempfile.mkdtemp()
        self.path = os.path.join(folder, "docker.sock")
        self.server = UnixServer(self.path, Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(lambda: (self.server.shutdown(), self.server.server_close(), os.unlink(self.path), os.rmdir(folder)))

    def test_lists_only_labelled_containers_of_the_project_including_stopped_ones(self):
        self.assertEqual(Docker(self.path).containers("clms-b9"), [container("worker-1")])
        method, path = self.requests[0]
        url = urlparse(path)
        self.assertEqual((method, url.path), ("GET", "/containers/json"))
        query = parse_qs(url.query)
        self.assertEqual(query["all"], ["true"])
        self.assertEqual(json.loads(query["filters"][0]), {"label": ["clms.watchdog=restart", "com.docker.compose.project=clms-b9"]})

    def test_unpause_and_restart_post_to_the_container(self):
        Docker(self.path).unpause("abc")
        Docker(self.path).restart("abc")
        self.assertEqual(self.requests, [("POST", "/containers/abc/unpause"), ("POST", "/containers/abc/restart?t=2")])

    def test_an_error_status_raises(self):
        self.status = 500
        with self.assertRaises(RuntimeError):
            Docker(self.path).restart("abc")


if __name__ == "__main__":
    unittest.main()
