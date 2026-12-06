"""CM-43 watchdog: restarts hung CLMS containers and tells the parent when the monitoring path stops (D9-5)."""

import http.client
import json
import os
import signal
import socket
import sys
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from urllib.parse import quote

import psycopg

# CM-54 §2.
TICK_S = 2
HTTP_TIMEOUT_S = 2
UNHEALTHY_S = 15
# A restarted container needs time to come up before the next restart.
RESTART_GAP_S = 30
# Lease + cycle: a normal takeover after a worker stops leaves a gap of about 15-16 s and must raise nothing.
NO_DECISION_S = 20
GPS_FRESH_S = 15
# When a signal comes back after a gap, gps-cloud has the new fix up to one worker cycle (5 s) before the worker stores it.
GPS_CONFIRM_S = 10
FIX_STALE_S = 60

HEALTH = {
    "worker-1": "http://worker-1:3500/health",
    "worker-2": "http://worker-2:3500/health",
    "notifier-1": "http://notifier-1:3400/health",
    "notifier-2": "http://notifier-2:3400/health",
    "gps-adapter-1": "http://gps-adapter-1:3100/health",
    "gps-adapter-2": "http://gps-adapter-2:3100/health",
    "checker-a": "http://checker-a:3301/health",
    "checker-b": "http://checker-b:3302/health",
    "checker-c": "http://checker-c:3303/health",
}
NOTIFIERS = ["http://notifier-1:3400", "http://notifier-2:3400"]
WORKER_SERVICES = ["worker-1", "worker-2"]
ADAPTER_SERVICES = ["gps-adapter-1", "gps-adapter-2"]
NOTIFIER_SERVICES = ["notifier-1", "notifier-2"]
LABEL = "clms.watchdog=restart"

# Same children as the worker watches. The session start counts as a decision and a fix, so a new session gets grace.
SESSIONS_SQL = """
SELECT s.id::text, s.child_id::text, d.external_id,
  extract(epoch FROM now() - greatest(s.started_at,
    (SELECT max(x.decided_at) FROM decisions x WHERE x.child_id = s.child_id AND x.decided_at >= s.started_at)))::float8,
  extract(epoch FROM now() - greatest(s.started_at,
    (SELECT max(f.recorded_at) FROM location_fixes f WHERE f.child_id = s.child_id)))::float8
FROM monitoring_sessions s
JOIN devices d ON d.child_id = s.child_id
WHERE s.stopped_at IS NULL AND EXISTS (SELECT 1 FROM areas a WHERE a.child_id = s.child_id AND a.active)
"""
PENDING_SQL = "SELECT id::text FROM alerts WHERE status = 'PENDING' AND created_at < now() - interval '30 seconds'"


class Watchdog:
    def __init__(self, *, query, docker, project, token, health=HEALTH, notifiers=NOTIFIERS,
                 gps_cloud="http://gps-cloud:3200", now=time.monotonic, log=print):
        self.query = query
        self.docker = docker
        self.project = project
        self.token = token
        self.health = dict(health)
        self.notifiers = notifiers
        self.gps_cloud = gps_cloud
        self.now = now
        self.log = log
        started = now()
        self.last_ok = {name: started for name in self.health}
        self.up = {}
        self.restarted = {}
        self.sessions = []
        self.db_ok = False
        self.notifiers_down = False
        # session id -> decision age when its NO_DECISION fault went out; a smaller age means a new decision.
        self.no_decision = {}
        self.gps_raised = set()
        # session id -> when its GPS path was first seen stopped.
        self.gps_since = {}
        self.pending_seen = None
        self.next_notifier = 0
        self.pool = ThreadPoolExecutor(len(self.health))

    def tick(self):
        self.notifiers_down = False
        # The fault goes out before any restart, so a quick recovery cannot hide it from the parent.
        for rule in (self.check_sessions, self.check_pending, self.check_health):
            try:
                rule()
            except Exception as err:
                self.log(f"{rule.__name__} failed: {' | '.join(str(err).splitlines())}")

    def check_sessions(self):
        self.db_ok = False
        self.sessions = self.query(SESSIONS_SQL)
        self.db_ok = True
        live = {row[0] for row in self.sessions}
        self.no_decision = {k: v for k, v in self.no_decision.items() if k in live}
        gps = set()
        for session_id, child_id, external_id, decision_age, fix_age in self.sessions:
            self.raise_no_decision(session_id, child_id, decision_age, decision_age > NO_DECISION_S)
            # Without decisions no fix is stored either; that case is rule b's, and an adapter restart does not help.
            if decision_age <= NO_DECISION_S and fix_age > FIX_STALE_S and self.gps_fresh(external_id):
                gps.add(session_id)
                if self.now() - self.gps_since.setdefault(session_id, self.now()) < GPS_CONFIRM_S:
                    continue
                if session_id not in self.gps_raised and self.post_fault("GPS_PATH", child_id):
                    self.gps_raised.add(session_id)
                    self.log(f"MONITORING_FAULT GPS_PATH for child {child_id}")
                self.restart(ADAPTER_SERVICES, f"GPS path stopped for child {child_id}")
        self.gps_raised &= gps
        self.gps_since = {k: v for k, v in self.gps_since.items() if k in gps}

    def raise_no_decision(self, session_id, child_id, decision_age, active):
        if decision_age >= self.no_decision.get(session_id, float("inf")):
            self.no_decision[session_id] = decision_age
            return
        self.no_decision.pop(session_id, None)
        if active and self.post_fault("NO_DECISION", child_id):
            self.no_decision[session_id] = decision_age
            self.log(f"MONITORING_FAULT NO_DECISION for child {child_id}")

    def gps_fresh(self, external_id):
        try:
            body = self.get_json(f"{self.gps_cloud}/devices/{quote(external_id, safe='')}/latest")
            recorded = datetime.fromisoformat(body["recorded_at"].replace("Z", "+00:00"))
            return time.time() - recorded.timestamp() < GPS_FRESH_S
        except Exception:
            return False

    def post_fault(self, reason, child_id):
        # Both notifiers already failed in this round: the post waits for the next round instead of 4 s per session.
        if self.notifiers_down:
            return False
        body = json.dumps({"reason": reason, "child_id": child_id}).encode()
        for base in self.notifiers:
            request = urllib.request.Request(
                f"{base}/internal/monitoring-fault", data=body, method="POST",
                headers={"content-type": "application/json", "x-internal-token": self.token},
            )
            try:
                with urllib.request.urlopen(request, timeout=HTTP_TIMEOUT_S):
                    return True
            except Exception as err:
                self.log(f"fault post to {base} failed: {err}")
        self.notifiers_down = True
        return False

    # An alert stays PENDING while no tab is open, so one notifier restart per alert, never a loop. Alerts already
    # PENDING when the watchdog starts are not counted, so a watchdog restart restarts no notifier.
    def check_pending(self):
        if not self.db_ok:
            return
        ids = {row[0] for row in self.query(PENDING_SQL)}
        for alert_id in sorted(ids - (self.pending_seen if self.pending_seen is not None else ids)):
            self.log(f"delivery fault: alert {alert_id} PENDING for over 30 s")
            unhealthy = [s for s in NOTIFIER_SERVICES if self.up.get(s) is False]
            if not unhealthy:
                unhealthy = [NOTIFIER_SERVICES[self.next_notifier]]
                self.next_notifier = 1 - self.next_notifier
            self.restart(unhealthy, f"alert {alert_id} not delivered")
        self.pending_seen = ids

    def check_health(self):
        self.up = dict(zip(self.health, self.pool.map(self.healthy, self.health.values())))
        t = self.now()
        for name, ok in self.up.items():
            if ok:
                self.last_ok[name] = t
                continue
            if t - self.last_ok[name] <= UNHEALTHY_S:
                continue
            # A DB client cannot recover while the database is down, and restarting it does not help.
            if not self.db_ok and name in WORKER_SERVICES + NOTIFIER_SERVICES:
                continue
            # The restart lets the workers decide at once, so the gap could stay below rule b's limit.
            if name in WORKER_SERVICES and not any(self.up.get(w) for w in WORKER_SERVICES):
                for session_id, child_id, _external_id, decision_age, _fix_age in self.sessions:
                    self.raise_no_decision(session_id, child_id, decision_age, True)
            self.restart([name], f"no healthy answer for {t - self.last_ok[name]:.0f} s")

    def healthy(self, url):
        try:
            with urllib.request.urlopen(url, timeout=HTTP_TIMEOUT_S) as res:
                return res.status == 200
        except Exception:
            return False

    def get_json(self, url):
        with urllib.request.urlopen(url, timeout=HTTP_TIMEOUT_S) as res:
            return json.load(res)

    def restart(self, services, why):
        t = self.now()
        due = [s for s in services if t - self.restarted.get(s, float("-inf")) >= RESTART_GAP_S]
        if not due:
            return
        try:
            containers = self.docker.containers(self.project)
        except Exception as err:
            self.log(f"restart of {', '.join(due)} failed: {err}")
            return
        for c in containers:
            labels = c.get("Labels") or {}
            service = labels.get("com.docker.compose.service")
            # The list is filtered by label already; this check keeps an unlabelled container safe all the same.
            # A created container waits for its dependencies in compose up.
            if service not in due or labels.get("clms.watchdog") != "restart" or c.get("State") == "created":
                continue
            try:
                if c.get("State") == "paused":
                    self.docker.unpause(c["Id"])
                self.docker.restart(c["Id"])
                self.restarted[service] = t
                self.log(f"restarted {service}: {why}")
            except Exception as err:
                self.log(f"restart of {service} ({c['Id']}) failed: {err}")


class UnixConnection(http.client.HTTPConnection):
    def __init__(self, path, timeout):
        super().__init__("localhost", timeout=timeout)
        self.socket_path = path

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self.socket_path)


class Docker:
    """The three Docker API calls the watchdog needs, over the Unix socket (D9-6)."""

    def __init__(self, path="/var/run/docker.sock"):
        self.path = path

    def call(self, method, url):
        conn = UnixConnection(self.path, timeout=15)
        try:
            conn.request(method, url)
            res = conn.getresponse()
            body = res.read()
            if res.status >= 300:
                raise RuntimeError(f"docker {method} {url} answered {res.status}: {body[:200]!r}")
            return json.loads(body) if body else None
        finally:
            conn.close()

    def containers(self, project):
        filters = json.dumps({"label": [LABEL, f"com.docker.compose.project={project}"]})
        # all=true: a killed container is listed too, and a restart starts it.
        return self.call("GET", f"/containers/json?all=true&filters={quote(filters)}")

    def unpause(self, cid):
        self.call("POST", f"/containers/{quote(cid)}/unpause")

    def restart(self, cid):
        self.call("POST", f"/containers/{quote(cid)}/restart?t=2")


def database(url):
    conn = None

    def query(sql):
        nonlocal conn
        try:
            if conn is None or conn.closed:
                conn = psycopg.connect(
                    url, autocommit=True, connect_timeout=2, application_name="clms-watchdog",
                    options="-c statement_timeout=1500 -c default_transaction_read_only=on",
                )
            return conn.execute(sql).fetchall()
        except Exception:
            if conn is not None:
                conn.close()
            conn = None
            raise

    return query


def main():
    env = {name: os.environ.get(name, "") for name in ("DATABASE_URL", "INTERNAL_TOKEN", "COMPOSE_PROJECT")}
    missing = [name for name, value in env.items() if not value]
    if missing or len(env["INTERNAL_TOKEN"]) < 32:
        print(f"required: DATABASE_URL, COMPOSE_PROJECT and INTERNAL_TOKEN (at least 32 characters); missing {missing}", flush=True)
        sys.exit(2)
    # PID 1 gets no default SIGTERM action, so without this docker stop waits for SIGKILL.
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    dog = Watchdog(
        query=database(env["DATABASE_URL"]), docker=Docker(), project=env["COMPOSE_PROJECT"],
        token=env["INTERNAL_TOKEN"], log=lambda line: print(line, flush=True),
    )
    print(f"watchdog running for project {env['COMPOSE_PROJECT']}", flush=True)
    while True:
        started = time.monotonic()
        dog.tick()
        time.sleep(max(0.0, TICK_S - (time.monotonic() - started)))


if __name__ == "__main__":
    main()
