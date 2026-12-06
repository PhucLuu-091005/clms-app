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
  };
  return c;
}

async function killBackend(c) {
  const t0 = Date.now();
  await compose("kill", "server-1");
  c.log("killed server-1; GET /api/children through lb-1 for 15 s");
  const answers = [];
  while (Date.now() - t0 < 15_000) answers.push(await c.s.api("GET", "/children"));
  const failed = answers.filter((r) => r.status !== 200);
  const drop = c.probe.events.find((e) => e.name === "disconnect" && e.t >= t0);
  const back = drop && c.probe.events.find((e) => e.name === "connect" && e.t > drop.t);
  const socket = !drop ? "socket stayed connected (on server-2)" : back ? `socket reconnected ${secs(back.t - t0)} after the kill` : "socket did not reconnect";
  c.log(`${answers.length} requests, ${failed.length} failed, slowest ${Math.max(...answers.map((r) => r.ms))} ms; ${socket}`);
  await compose("up", "-d", "--no-deps", "--wait", "server-1");
  return {
    pass: failed.length === 0 && (!drop || (back && back.t - t0 <= 10_000)),
    summary: `${answers.length - failed.length}/${answers.length} API requests OK, slowest ${Math.max(...answers.map((r) => r.ms))} ms; ${socket}`,
  };
}

async function wrongChecker(c) {
  await compose("-f", "docker-compose.yml", "-f", "scripts/evidence/fault-injection.checker-a.yml", "up", "-d", "--no-deps", "--wait", "checker-a");
  const t0 = await dbNow();
  c.log("checker-a now answers the opposite of checker-c; child is INSIDE; watching 20 s");
  await sleep(20_000);
  // Only decisions that reached the checkers say anything about the voter.
  const ds = (await c.decisions(t0)).filter((d) => d.vote_b);
  const [iso] = await rows(`SELECT ${epoch("occurred_at")} AS at FROM checker_faults WHERE checker = 'A' AND kind = 'ISOLATED' AND occurred_at > ${at(t0)} ORDER BY id LIMIT 1`);
  const wrongA = ds.filter((d) => d.vote_a === "OUTSIDE").length;
  for (const d of ds) c.log(`decision ${d.id}: ${d.result} votes ${d.vote_a}/${d.vote_b}/${d.vote_c}`);
  await compose("up", "-d", "--no-deps", "--wait", "checker-a");
  c.log("checker-a restored");
  const allRight = ds.every((d) => d.result === "INSIDE" && d.vote_a !== "INSIDE");
  return {
    pass: ds.length >= 3 && allRight && wrongA > 0 && Boolean(iso),
    summary: `${ds.filter((d) => d.result === "INSIDE").length}/${ds.length} decisions INSIDE (correct) with A voting OUTSIDE ${wrongA}x; A isolated ${iso ? `${secs(iso.at - t0)} after the fault` : "never"}`,
  };
}

async function killDbPrimary(c) {
  const leader = (await patroni()).find((m) => m.Role === "Leader").Member;
  const { config_version: marker } = await c.area(BIG_AREA);
  const tDb = await dbNow();
  const t0 = Date.now();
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
  await docker("network", "disconnect", net, id);
  c.log(`disconnected ${replica} from ${net}`);
  await write("network lost");
  // The alias keeps the name db-N that Patroni and HAProxy use.
  await docker("network", "connect", "--alias", replica, net, id);
  await docker("pause", id);
  c.log(`reconnected and paused ${replica}`);
  await write("paused");
  await docker("unpause", id);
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
    await compose("kill", ...services);
    await c.area(FAR_AREA);
    const alert = await c.newAlert(t0);
    const done = alert && (await c.delivered(alert.id, limitMs + 10_000));
    const count = (await c.alerts(t0)).length;
    const ms = done ? done.delivered - alert.created : undefined;
    c.log(`killed ${services.join(" + ")}: OUT_OF_AREA delivered ${ms !== undefined ? secs(ms) : "never"} after commit (limit ${secs(limitMs)}), ${count} alert(s)`);
    await compose("up", "-d", "--no-deps", "--wait", ...services);
    return { ok: ms !== undefined && ms <= limitMs && count === 1, text: `${services.join("+")} killed: delivered ${ms !== undefined ? secs(ms) : "never"}` };
  };
  // One notifier left keeps delivering; with both dead the alert waits in the outbox for the watchdog restart.
  const one = await step(["notifier-1"], 10_000);
  const both = await step(["notifier-1", "notifier-2"], 45_000);
  await c.area(BIG_AREA);
  return { pass: one.ok && both.ok, summary: `${one.text} (limit 10 s); ${both.text} (watchdog restart, limit 45 s); 1 alert each` };
}

async function clientDisconnect(c) {
  c.probe.close();
  const t0 = await dbNow();
  await c.area(FAR_AREA);
  const alert = await c.newAlert(t0);
  await sleep(8000);
  const [waiting] = alert ? await rows(`SELECT status, attempts FROM alerts WHERE id = '${alert.id}'`) : [];
  c.log(`page closed; alert ${waiting?.status} after ${waiting?.attempts} sends`);
  c.probe = c.s.probe();
  const connected = await waitFor(async () => c.probe.events.find((e) => e.name === "connect"), 15_000);
  const got = alert && (await waitFor(async () => c.probe.events.find((e) => e.name === "alert:new" && e.data.id === alert.id), 15_000));
  const ms = got && connected ? got.t - connected.t : undefined;
  c.log(`page back; alert shown ${ms !== undefined ? secs(ms) : "never"} after the reconnect`);
  await c.area(BIG_AREA);
  return {
    pass: waiting?.status === "PENDING" && ms !== undefined && ms <= 10_000,
    summary: `alert stayed PENDING (${waiting?.attempts} sends) while no page was open; shown ${ms !== undefined ? secs(ms) : "never"} after the page reconnected (limit 10 s)`,
  };
}

async function monitoringOffPending(c) {
  c.probe.close();
  const t0 = await dbNow();
  await c.area(FAR_AREA);
  const alert = await c.newAlert(t0);
  await c.monitoring(false);
  const [a] = alert ? await rows(`SELECT status, delivered_at FROM alerts WHERE id = '${alert.id}'`) : [];
  const [session] = alert ? await rows(`SELECT ${epoch("stopped_at")} AS stopped FROM monitoring_sessions WHERE id = '${alert.session_id}'`) : [];
  c.log(`alert PENDING with no page open; monitoring off -> alert ${a?.status}`);
  c.probe = c.s.probe();
  await sleep(8000);
  const pushed = alert && c.probe.events.some((e) => e.name === "alert:new" && e.data.id === alert.id);
  const after = session?.stopped ? (await c.decisions(session.stopped, `AND session_id = '${alert.session_id}'`)).length : -1;
  c.log(`page reopened: alert pushed ${pushed}; decisions after the stop ${after}`);
  await c.area(BIG_AREA);
  await c.monitoring(true);
  return {
    pass: a?.status === "CANCELLED" && a.delivered_at === null && !pushed && after === 0,
    summary: `pending alert ${a?.status ?? "missing"}, never delivered: ${a?.delivered_at === null && !pushed}; decisions after the stop: ${after}`,
  };
}

async function killLeaseWorker(c) {
  const t0 = await dbNow();
  await c.area(FAR_AREA);
  const alert = await c.newAlert(t0);
  const [lease] = await rows(`SELECT worker_id, token FROM worker_leases WHERE child_id = '${c.child}'`);
  const tKill = await dbNow();
  await compose("kill", lease.worker_id);
  c.log(`child OUTSIDE with one alert; killed the lease holder ${lease.worker_id} (token ${lease.token})`);
  const taken = await waitFor(async () => (await c.decisions(tKill, `AND lease_token <> ${lease.token}`))[0], 40_000);
  await sleep(10_000);
  const count = alert ? (await c.alerts(t0)).length : 0;
  const [now] = await rows(`SELECT worker_id FROM worker_leases WHERE child_id = '${c.child}'`);
  const ms = taken ? taken.at - tKill : undefined;
  c.log(`taken over by ${now?.worker_id} ${ms !== undefined ? secs(ms) : "never"} after the kill (${taken?.result}); OUT_OF_AREA alerts in the episode: ${count}`);
  await c.area(BIG_AREA);
  await compose("up", "-d", "--no-deps", "--wait", lease.worker_id);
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
  await c.monitoring(true);
  const summary = [];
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
  report(outDir, "summary.txt", summary);
  c.probe.close();
  await c.monitoring(false);
  process.exitCode = summary.every((l) => l.startsWith("PASS")) ? 0 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
