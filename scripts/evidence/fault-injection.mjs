// CM-46 (D10-7): the 9 fault scenarios of Q7e on a running stack, each with one automatic Pass/Fail check and its
// timings. Writes <out-dir>/<nn>-<name>.txt and <out-dir>/summary.txt.
// Usage: node scripts/evidence/fault-injection.mjs <out-dir> [all | 1,3,9]
// The watchdog restarts a killed or hung worker, notifier, adapter or checker about 16 s after it turns unhealthy;
// the checks below expect that and wait for every service to be healthy again before the next scenario.
import { fileURLToPath } from "node:url";
import { args, BIG_AREA, compose, dbNow, docker, FAR_AREA, gpsControl, report, rows, session, sleep, sql, waitFor } from "./probe.mjs";

const secs = (ms) => `${(ms / 1000).toFixed(1)} s`;
const at = (ms) => `to_timestamp(${ms / 1000})`;
const epoch = (col) => `extract(epoch FROM ${col}) * 1000`;

async function patroni() {
  for (const node of ["db-1", "db-2", "db-3"]) {
    try {
      return JSON.parse(await compose("exec", "-T", node, "timeout", "8", "patronictl", "-c", "/etc/clms-db/patroni.yml", "list", "-f", "json"));
    } catch {
      // That node is down; ask the next one.
    }
  }
  throw new Error("no Patroni node answers");
}

// One leader and both replicas streaming: the state every database scenario starts from and must return to.
const clusterHealthy = async () => {
  const m = await patroni();
  return m.length === 3 && m.filter((x) => x.Role === "Leader").length === 1 && m.filter((x) => x.State === "streaming").length === 2;
};

async function stackHealthy() {
  const ps = (await compose("ps", "-a", "--format", "json")).split("\n").filter(Boolean).map((l) => JSON.parse(l));
  return ps.every((p) => ["migrate", "pgtools"].includes(p.Service) || (p.State === "running" && ["healthy", ""].includes(p.Health)));
}

function context(s, child) {
  const c = {
    s,
    child,
    probe: s.probe(),
    lines: [],
    log(msg) {
      const line = `${new Date().toISOString()} ${msg}`;
      c.lines.push(line);
      console.log(`  ${line}`);
    },
    area: (area) => s.must("PUT", `/children/${child}/area`, area),
    monitoring: (enabled) => s.must("PUT", `/children/${child}/monitoring`, { enabled }),
    decisions: (sinceMs, extra = "") =>
      rows(`SELECT id, result, reason, vote_a, vote_b, vote_c, lease_token, ${epoch("decided_at")} AS at FROM decisions
            WHERE child_id = '${child}' AND decided_at > ${at(sinceMs)} ${extra} ORDER BY id`),
    alerts: (sinceMs, type = "OUT_OF_AREA") =>
      rows(`SELECT id, session_id, status, attempts, ${epoch("created_at")} AS created, ${epoch("delivered_at")} AS delivered FROM alerts
            WHERE child_id = '${child}' AND type = '${type}' AND created_at > ${at(sinceMs)} ORDER BY created_at`),
    async firstResult(result, sinceMs, timeoutMs) {
      return waitFor(async () => (await c.decisions(sinceMs, `AND result = '${result}'`))[0], timeoutMs);
    },
    async newAlert(sinceMs, timeoutMs = 20_000) {
      return waitFor(async () => (await c.alerts(sinceMs))[0], timeoutMs);
    },
    async delivered(alertId, timeoutMs) {
      return waitFor(async () => (await rows(`SELECT ${epoch("delivered_at")} AS delivered FROM alerts WHERE id = '${alertId}' AND delivered_at IS NOT NULL`))[0], timeoutMs);
    },
    reconnect() {
      c.probe.close();
      c.probe = s.probe();
    },
    // A failed restore is logged, never thrown: the scenario's own result and the next restores still count.
    async restore(label, fn) {
      try {
        await fn();
      } catch (err) {
        c.log(`restore ${label} failed: ${err.message}`);
      }
    },
    shown: (alertId, timeoutMs = 15_000) =>
      waitFor(async () => c.probe.events.find((e) => e.name === "alert:new" && e.data.id === alertId), timeoutMs),
  };
  return c;
}

const SERVERS = ["server-1", "server-2"];
const OTHER_PAGE = "another page of this account is open (the alert turned DELIVERED with the probe closed): close it or set EVIDENCE_EMAIL";

// Websockets on port 3000 in the server's own TCP table; nginx keeps no upstream keepalive, so API requests come and go.
async function websockets(service) {
  const text = await compose("exec", "-T", service, "cat", "/proc/net/tcp", "/proc/net/tcp6");
  return text.split("\n").filter((l) => /^\s*\d+: [0-9A-F]+:0BB8 [0-9A-F]+:[0-9A-F]{4} 01 /.test(l)).length;
}

// Reopens the probe and finds the one server whose websocket count grew with it.
async function probeServer(c) {
  for (let i = 0; i < 3; i++) {
    c.probe.close();
    await sleep(1500);
    const before = await Promise.all(SERVERS.map(websockets));
    c.probe = c.s.probe();
    if (!(await waitFor(async () => c.probe.connected(), 10_000))) continue;
    await sleep(1000);
    const after = await Promise.all(SERVERS.map(websockets));
    const grown = SERVERS.filter((_, k) => after[k] > before[k]);
    if (grown.length === 1) return grown[0];
  }
  return undefined;
}

// The server that holds the page's socket dies: the API must go on and the page must reconnect and still get alerts.
async function killBackend(c) {
  const holder = await probeServer(c);
  if (!holder) return { pass: false, summary: "could not tell which server holds the probe socket" };
  const t0 = Date.now();
  try {
    await compose("kill", holder);
    c.log(`the probe socket was on ${holder}; killed it; GET /api/children through lb-1 for 15 s`);
    const answers = [];
    while (Date.now() - t0 < 15_000) answers.push(await c.s.api("GET", "/children"));
    const failed = answers.filter((r) => r.status !== 200);
    const slowest = Math.max(...answers.map((r) => r.ms));
    const drop = c.probe.events.find((e) => e.name === "disconnect" && e.t >= t0);
    const back = drop && c.probe.events.find((e) => e.name === "connect" && e.t > drop.t);
    c.log(`${answers.length} requests, ${failed.length} failed, slowest ${slowest} ms; socket ${back ? `reconnected ${secs(back.t - t0)} after the kill` : "did not reconnect"}`);
    const tDb = await dbNow();
    await c.area(FAR_AREA);
    const alert = await c.newAlert(tDb);
    const shown = alert && (await c.shown(alert.id));
    const done = shown && (await c.delivered(alert.id, 5000));
    c.log(`OUT_OF_AREA after the kill: shown on the reconnected page ${Boolean(shown)}, delivered ${done ? secs(done.delivered - alert.created) : "never"} after commit`);
    return {
      pass: failed.length === 0 && Boolean(back) && back.t - t0 <= 10_000 && Boolean(done),
      summary: `${holder} (probe socket) killed: ${answers.length - failed.length}/${answers.length} API requests OK, slowest ${slowest} ms; socket ${back ? `reconnected after ${secs(back.t - t0)} (limit 10 s)` : "never reconnected"}; alert after the kill delivered ${done ? secs(done.delivered - alert.created) : "never"} after commit`,
    };
  } finally {
    await c.restore(holder, () => compose("up", "-d", "--no-deps", "--wait", holder));
    await c.restore("area", () => c.area(BIG_AREA));
  }
}

const FLIP = ["-f", "docker-compose.yml", "-f", "scripts/evidence/fault-injection.checker-a.yml"];

// Phase 1: child INSIDE, A votes OUTSIDE (false alarm side). Phase 2: child OUTSIDE, A votes INSIDE (SAF-1 side).
async function wrongChecker(c) {
  try {
    await compose(...FLIP, "up", "-d", "--no-deps", "--wait", "checker-a");
    const t0 = await dbNow();
    c.log("phase 1: checker-a answers the opposite of checker-c; child INSIDE; watching 20 s");
    await sleep(20_000);
    // Only decisions that reached the checkers say anything about the voter.
    const ds = (await c.decisions(t0)).filter((d) => d.vote_b);
    const [iso] = await rows(`SELECT ${epoch("occurred_at")} AS at FROM checker_faults WHERE checker = 'A' AND kind = 'ISOLATED' AND occurred_at > ${at(t0)} ORDER BY id LIMIT 1`);
    for (const d of ds) c.log(`decision ${d.id}: ${d.result} votes ${d.vote_a}/${d.vote_b}/${d.vote_c}`);
    const phase1 = ds.length >= 3 && ds.every((d) => d.result === "INSIDE" && d.vote_a !== "INSIDE") && ds.some((d) => d.vote_a === "OUTSIDE") && Boolean(iso);

    // A must be back in the vote, or phase 2 would only see an isolated A.
    await compose("up", "-d", "--no-deps", "--wait", "checker-a");
    const back = await waitFor(async () => (await rows(`SELECT 1 FROM checker_faults WHERE checker = 'A' AND kind = 'READMITTED' AND occurred_at > ${at(t0)}`))[0], 75_000, 2000);
    c.log(`checker-a restored; readmitted: ${Boolean(back)}`);
    await compose(...FLIP, "up", "-d", "--no-deps", "--wait", "checker-a");
    const t1 = await dbNow();
    await c.area(FAR_AREA);
    c.log("phase 2: flip proxy again; child moved OUTSIDE its area; watching 20 s");
    await sleep(20_000);
    const far = (await c.decisions(t1, `AND area_id = (SELECT id FROM areas WHERE child_id = '${c.child}' AND active)`)).filter((d) => d.vote_b);
    for (const d of far) c.log(`decision ${d.id}: ${d.result} votes ${d.vote_a}/${d.vote_b}/${d.vote_c}`);
    const alerts = await c.alerts(t1);
    const phase2 =
      far.length >= 3 && far.every((d) => d.result === "OUTSIDE" && d.vote_a !== "OUTSIDE") && far.some((d) => d.vote_a === "INSIDE") && alerts.length === 1;
    return {
      pass: phase1 && Boolean(back) && phase2,
      summary:
        `INSIDE child: ${ds.filter((d) => d.result === "INSIDE").length}/${ds.length} decisions INSIDE with A voting OUTSIDE ${ds.filter((d) => d.vote_a === "OUTSIDE").length}x, A isolated ${iso ? `${secs(iso.at - t0)} after the fault` : "never"}; ` +
        `OUTSIDE child: ${far.filter((d) => d.result === "OUTSIDE").length}/${far.length} decisions OUTSIDE, never INSIDE, with A voting INSIDE ${far.filter((d) => d.vote_a === "INSIDE").length}x, ${alerts.length} OUT_OF_AREA alert`,
    };
  } finally {
    await c.restore("checker-a", () => compose("up", "-d", "--no-deps", "--wait", "checker-a"));
    await c.restore("area", () => c.area(BIG_AREA));
  }
}

async function killDbPrimary(c) {
  const leader = (await patroni()).find((m) => m.Role === "Leader").Member;
  const { config_version: marker } = await c.area(BIG_AREA);
  const tDb = await dbNow();
  const t0 = Date.now();
  try {
    return await afterLeaderKill(c, leader, marker, tDb, t0);
  } finally {
    await c.restore(leader, () => compose("start", leader));
  }
}

async function afterLeaderKill(c, leader, marker, tDb, t0) {
  await compose("kill", leader);
  c.log(`area version ${marker} committed through the API, then killed the leader ${leader}; a write every ~1 s`);
  let writeMs;
  while (Date.now() - t0 < 90_000) {
    const r = await c.s.api("PUT", `/children/${c.child}/area`, BIG_AREA);
    if (r.status === 200) {
      writeMs = Date.now() - t0;
      break;
    }
  }
  const newLeader = (await patroni()).find((m) => m.Role === "Leader")?.Member;
  const kept = (await sql(`SELECT count(*) FROM areas WHERE child_id = '${c.child}' AND version = ${marker}`)) === "1";
  const decided = await c.firstResult("INSIDE", tDb + (writeMs ?? 0), 30_000);
  c.log(`write OK after ${writeMs ? secs(writeMs) : "never"}; new leader ${newLeader}; marker kept: ${kept}; next decision ${decided ? secs(decided.at - tDb) : "none"} after the kill`);
  await compose("start", leader);
  const healed = await waitFor(clusterHealthy, 180_000, 2000);
  c.log(`${leader} back as a replica: ${Boolean(healed)}`);
  return {
    pass: writeMs !== undefined && writeMs <= 60_000 && kept && Boolean(decided) && Boolean(healed),
    summary: `write OK ${writeMs ? secs(writeMs) : "never"} after the kill (limit 60 s), ${leader} -> ${newLeader}, committed area version ${kept ? "kept" : "LOST"}, decisions resumed ${decided ? secs(decided.at - tDb) : "never"} after the kill`,
  };
}

async function replicaLoss(c) {
  const replica = (await patroni()).find((m) => m.Role !== "Leader").Member;
  const id = await compose("ps", "-q", replica);
  const net = (await docker("inspect", "-f", "{{range $k, $v := .NetworkSettings.Networks}}{{$k}}{{end}}", id)).trim();
  const writes = [];
  const write = async (label) => {
    for (let i = 0; i < 3; i++) {
      const r = await c.s.api("PUT", `/children/${c.child}/area`, BIG_AREA);
      writes.push(r);
      c.log(`${label}: write ${r.status} in ${r.ms} ms`);
    }
  };
  // The alias keeps the name db-N that Patroni and HAProxy use.
  const reconnect = () => docker("network", "connect", "--alias", replica, net, id);
  try {
    await docker("network", "disconnect", net, id);
    c.log(`disconnected ${replica} from ${net}`);
    await write("network lost");
    await reconnect();
    // A streaming replica that hangs stays "streaming" until wal_sender_timeout (RUN-NOTES B8): pause one of those.
    const streaming = await waitFor(clusterHealthy, 120_000, 2000);
    await docker("pause", id);
    c.log(`reconnected ${replica}, streaming again: ${Boolean(streaming)}; paused it`);
    await write("paused");
  } finally {
    await c.restore("network", async () => {
      if (!(await docker("inspect", "-f", "{{len .NetworkSettings.Networks}}", id)).startsWith("0")) return;
      await reconnect();
    });
    await c.restore("unpause", async () => {
      if ((await docker("inspect", "-f", "{{.State.Paused}}", id)) === "true") await docker("unpause", id);
    });
  }
  const t0 = Date.now();
  const healed = await waitFor(clusterHealthy, 120_000, 2000);
  c.log(`unpaused ${replica}; streaming again after ${healed ? secs(Date.now() - t0) : "never"}`);
  const ok = writes.every((r) => r.status === 200 && r.ms < 3000);
  return {
    pass: ok && Boolean(healed),
    summary: `${writes.filter((r) => r.status === 200).length}/${writes.length} API writes OK with ${replica} cut off then paused, slowest ${Math.max(...writes.map((r) => r.ms))} ms (limit 3 s); replica streaming again: ${Boolean(healed)}`,
  };
}

// SAF-1: every decision on bad GPS data must be UNKNOWN, never INSIDE.
async function badGps(c) {
  try {
    return await badGpsModes(c);
  } finally {
    await c.restore("gps-cloud", () => gpsControl({ fault: "none" }));
  }
}

async function badGpsModes(c) {
  const parts = [];
  let pass = true;
  for (const fault of ["null", "malformed", "wrongDevice", "jump", "delay", "http500"]) {
    await gpsControl({ fault, delay_ms: 1000 });
    await sleep(1500);
    const t0 = await dbNow();
    await sleep(10_000);
    const ds = await c.decisions(t0);
    await gpsControl({ fault: "none" });
    const tClear = await dbNow();
    const back = await c.firstResult("INSIDE", tClear, 45_000);
    const reasons = [...new Set(ds.map((d) => `${d.result}/${d.reason}`))].join(",");
    const ok = ds.length > 0 && ds.every((d) => d.result === "UNKNOWN") && Boolean(back);
    pass &&= ok;
    c.log(`${fault}: ${ds.length} decisions ${reasons}; INSIDE again ${back ? secs(back.at - tClear) : "never"} after clearing`);
    parts.push(`${fault} ${ds.filter((d) => d.result === "UNKNOWN").length}/${ds.length} UNKNOWN (${[...new Set(ds.map((d) => d.reason))].join(",")}), back ${back ? secs(back.at - tClear) : "never"}`);
  }
  return { pass, summary: parts.join("; ") };
}

async function killNotifier(c) {
  const step = async (services, limitMs) => {
    await c.area(BIG_AREA);
    await c.firstResult("INSIDE", await dbNow(), 20_000);
    const t0 = await dbNow();
    try {
      await compose("kill", ...services);
      await c.area(FAR_AREA);
      const alert = await c.newAlert(t0);
      const done = alert && (await c.delivered(alert.id, limitMs + 10_000));
      const count = (await c.alerts(t0)).length;
      const ms = done ? done.delivered - alert.created : undefined;
      c.log(`killed ${services.join(" + ")}: OUT_OF_AREA delivered ${ms !== undefined ? secs(ms) : "never"} after commit (limit ${secs(limitMs)}), ${count} alert(s)`);
      return { ok: ms !== undefined && ms <= limitMs && count === 1, text: `${services.join("+")} killed: delivered ${ms !== undefined ? secs(ms) : "never"}` };
    } finally {
      await c.restore(services.join("+"), () => compose("up", "-d", "--no-deps", "--wait", ...services));
    }
  };
  let one, both;
  try {
    // One notifier left keeps delivering; with both dead the alert waits in the outbox for the watchdog restart.
    one = await step(["notifier-1"], 10_000);
    both = await step(["notifier-1", "notifier-2"], 45_000);
  } finally {
    await c.restore("area", () => c.area(BIG_AREA));
  }
  return { pass: one.ok && both.ok, summary: `${one.text} (limit 10 s); ${both.text} (watchdog restart, limit 45 s); 1 alert each` };
}

async function clientDisconnect(c) {
  c.probe.close();
  try {
    const t0 = await dbNow();
    await c.area(FAR_AREA);
    const alert = await c.newAlert(t0);
    await sleep(8000);
    const [waiting] = alert ? await rows(`SELECT status, attempts FROM alerts WHERE id = '${alert.id}'`) : [];
    c.log(`page closed; alert ${waiting?.status} after ${waiting?.attempts} sends`);
    if (waiting?.status === "DELIVERED") return { pass: false, summary: OTHER_PAGE };
    c.probe = c.s.probe();
    const connected = await waitFor(async () => c.probe.events.find((e) => e.name === "connect"), 15_000);
    const got = alert && (await c.shown(alert.id));
    const ms = got && connected ? got.t - connected.t : undefined;
    c.log(`page back; alert shown ${ms !== undefined ? secs(ms) : "never"} after the reconnect`);
    return {
      pass: waiting?.status === "PENDING" && ms !== undefined && ms <= 10_000,
      summary: `alert stayed PENDING (${waiting?.attempts} sends) while no page was open; shown ${ms !== undefined ? secs(ms) : "never"} after the page reconnected (limit 10 s)`,
    };
  } finally {
    await c.restore("area", () => c.area(BIG_AREA));
  }
}

async function monitoringOffPending(c) {
  c.probe.close();
  try {
    const t0 = await dbNow();
    await c.area(FAR_AREA);
    const alert = await c.newAlert(t0);
    // One resend round: an open page of the same account would mark it DELIVERED by now.
    await sleep(2000);
    if (alert && (await rows(`SELECT 1 FROM alerts WHERE id = '${alert.id}' AND status = 'DELIVERED'`))[0]) return { pass: false, summary: OTHER_PAGE };
    await c.monitoring(false);
    const [a] = alert ? await rows(`SELECT status, delivered_at FROM alerts WHERE id = '${alert.id}'`) : [];
    const [session] = alert ? await rows(`SELECT ${epoch("stopped_at")} AS stopped FROM monitoring_sessions WHERE id = '${alert.session_id}'`) : [];
    c.log(`alert PENDING with no page open; monitoring off -> alert ${a?.status}`);
    c.probe = c.s.probe();
    await sleep(8000);
    const pushed = alert && c.probe.events.some((e) => e.name === "alert:new" && e.data.id === alert.id);
    const after = session?.stopped ? (await c.decisions(session.stopped, `AND session_id = '${alert.session_id}'`)).length : -1;
    c.log(`page reopened: alert pushed ${pushed}; decisions after the stop ${after}`);
    return {
      pass: a?.status === "CANCELLED" && a.delivered_at === null && !pushed && after === 0,
      summary: `pending alert ${a?.status ?? "missing"}, never delivered: ${a?.delivered_at === null && !pushed}; decisions after the stop: ${after}`,
    };
  } finally {
    await c.restore("area", () => c.area(BIG_AREA));
    await c.restore("monitoring", () => c.monitoring(true));
  }
}

async function killLeaseWorker(c) {
  let lease;
  try {
    const t0 = await dbNow();
    await c.area(FAR_AREA);
    const alert = await c.newAlert(t0);
    [lease] = await rows(`SELECT worker_id, token FROM worker_leases WHERE child_id = '${c.child}'`);
    return await afterWorkerKill(c, t0, alert, lease, await dbNow());
  } finally {
    await c.restore("area", () => c.area(BIG_AREA));
    if (lease) await c.restore(lease.worker_id, () => compose("up", "-d", "--no-deps", "--wait", lease.worker_id));
  }
}

async function afterWorkerKill(c, t0, alert, lease, tKill) {
  await compose("kill", lease.worker_id);
  c.log(`child OUTSIDE with one alert; killed the lease holder ${lease.worker_id} (token ${lease.token})`);
  const taken = await waitFor(async () => (await c.decisions(tKill, `AND lease_token <> ${lease.token}`))[0], 40_000);
  await sleep(10_000);
  const count = alert ? (await c.alerts(t0)).length : 0;
  const [now] = await rows(`SELECT worker_id FROM worker_leases WHERE child_id = '${c.child}'`);
  const ms = taken ? taken.at - tKill : undefined;
  c.log(`taken over by ${now?.worker_id} ${ms !== undefined ? secs(ms) : "never"} after the kill (${taken?.result}); OUT_OF_AREA alerts in the episode: ${count}`);
  return {
    pass: ms !== undefined && ms <= 20_000 && taken.result === "OUTSIDE" && count === 1,
    summary: `${lease.worker_id} killed; ${now?.worker_id} decided ${ms !== undefined ? secs(ms) : "never"} later (limit 20 s), ${count} alert for the episode`,
  };
}

const SCENARIOS = [
  ["kill-backend", killBackend],
  ["wrong-checker", wrongChecker],
  ["kill-db-primary", killDbPrimary],
  ["replica-network-loss", replicaLoss],
  ["bad-gps", badGps],
  ["kill-notifier", killNotifier],
  ["client-disconnect", clientDisconnect],
  ["monitoring-off-pending", monitoringOffPending],
  ["kill-lease-worker", killLeaseWorker],
];

async function main() {
  const opt = args(process.argv.slice(2), {});
  const [outDir, which = "all"] = opt._;
  const picked = which === "all" ? SCENARIOS.map((_, i) => i + 1) : which.split(",").map(Number);
  if (!outDir || picked.some((n) => !(n >= 1 && n <= SCENARIOS.length))) throw new Error("usage: fault-injection.mjs <out-dir> [all | 1,3,9]");

  const s = await session();
  const child = await s.ensureChild("FI child", "fi-01", BIG_AREA);
  await gpsControl({ action: "restart", fault: "none", speed: 1 });
  const c = context(s, child);
  const summary = [];
  try {
    await c.monitoring(true);
    await runAll(c, picked, outDir, summary);
  } finally {
    c.probe.close();
    await c.restore("gps-cloud", () => gpsControl({ fault: "none" }));
    await c.restore("monitoring", () => c.monitoring(false));
  }
  report(outDir, "summary.txt", summary);
  process.exitCode = summary.length === picked.length && summary.every((l) => l.startsWith("PASS")) ? 0 : 1;
}

async function runAll(c, picked, outDir, summary) {
  for (const n of picked) {
    const [name, run] = SCENARIOS[n - 1];
    const nn = String(n).padStart(2, "0");
    console.log(`${nn} ${name}`);
    c.lines = [];
    if (!(await waitFor(stackHealthy, 180_000, 2000)) || !(await waitFor(clusterHealthy, 120_000, 2000))) throw new Error("the stack is not healthy");
    if (!c.probe.connected()) c.reconnect();
    if (!(await c.firstResult("INSIDE", await dbNow(), 30_000))) throw new Error("no INSIDE decision for the FI child: is fi-01 in GPS_CLOUD_DEVICES?");
    const start = Date.now();
    let result;
    try {
      result = await run(c);
    } catch (err) {
      result = { pass: false, summary: `error: ${err.message}` };
    }
    const line = `${result.pass ? "PASS" : "FAIL"} ${nn} ${name}: ${result.summary} (${secs(Date.now() - start)})`;
    c.lines.push(line);
    report(outDir, `${nn}-${name}.txt`, c.lines);
    summary.push(line);
    console.log(line);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
