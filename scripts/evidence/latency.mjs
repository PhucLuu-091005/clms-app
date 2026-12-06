// CM-74 (D10-8): n children walk across their area boundary (walk export) while the probe socket stands in for the
// page; reports decisions.latency_ms and alert created -> delivered from SQL.
// latency_ms runs from the lease through the fix fetch, the gate and the three checkers to the vote (F-5), without the
// commit. Usage: node scripts/evidence/latency.mjs <out-dir> [--minutes 30] [--children 20]
import { fileURLToPath } from "node:url";
import { args, dbNow, gpsControl, LAT, LON, report, rows, session, sleep } from "./probe.mjs";

// F-5: fetch + check under 1 s.
export const LIMIT_MS = 1000;

// Nearest rank on a sorted list, so every reported value is one that was measured.
export function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)];
}

export function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return { n: sorted.length, p50: percentile(sorted, 50), p95: percentile(sorted, 95), max: sorted.at(-1) ?? null };
}

const M_PER_DEG_LON = 111_320 * Math.cos((LAT * Math.PI) / 180);
// The walk goes from 300 m west to 300 m east of LON and back; areas spread along it cross at different times.
export function areaOf(i, n) {
  const x = n > 1 ? -250 + (i * 500) / (n - 1) : 0;
  return { kind: "circle", center: { lat: LAT, lon: Number((LON + x / M_PER_DEG_LON).toFixed(6)) }, radius_m: 100 };
}

const fmt = (s, unit) => `p50 ${s.p50 ?? "-"} ${unit}, p95 ${s.p95 ?? "-"} ${unit}, max ${s.max ?? "-"} ${unit} (n ${s.n})`;

async function main() {
  const opt = args(process.argv.slice(2), { minutes: "30", children: "20" });
  const outDir = opt._[0];
  const n = Number(opt.children);
  if (!outDir || !(n >= 1 && n <= 20)) throw new Error("usage: latency.mjs <out-dir> [--minutes 30] [--children 1..20]");

  const s = await session();
  const ids = [];
  let probe;
  try {
    await run();
  } finally {
    probe?.close();
    for (const id of ids) {
      await s.must("PUT", `/children/${id}/monitoring`, { enabled: false }).catch((err) => console.error(`monitoring off: ${err.message}`));
    }
  }

  async function run() {
    for (let i = 0; i < n; i++) {
      const nn = String(i + 1).padStart(2, "0");
      ids.push(await s.ensureChild(`Latency ${nn}`, `lat-${nn}`, areaOf(i, n)));
      // A fresh session per run, so no episode of an earlier run stays open.
      await s.must("PUT", `/children/${ids[i]}/monitoring`, { enabled: false });
    }
    probe = s.probe();
    await gpsControl({ action: "restart", fault: "none", speed: 1 });
    const start = await dbNow();
    for (const id of ids) await s.must("PUT", `/children/${id}/monitoring`, { enabled: true });
    const end = start + Number(opt.minutes) * 60_000;
    const where = (column) =>
      `child_id = ANY('{${ids.join(",")}}'::uuid[]) AND ${column} BETWEEN to_timestamp(${start / 1000}) AND to_timestamp(${end / 1000})`;
    console.log(`${n} children monitored from ${new Date(start).toISOString()} for ${opt.minutes} min`);
    while (Date.now() < end) {
      await sleep(Math.min(60_000, Math.max(0, end - Date.now())));
      const [c] = await rows(`SELECT count(*) AS decisions, max(latency_ms) AS max_ms FROM decisions WHERE ${where("decided_at")}`).catch(() => [{}]);
      console.log(`${new Date().toISOString()} decisions ${c.decisions} max ${c.max_ms} ms, probe ${probe.connected() ? "connected" : "DISCONNECTED"}`);
    }
    // The last alerts of the window get one resend round (at most 5 s) to reach the probe.
    await sleep(10_000);

    const decisions = await rows(`SELECT latency_ms, result, reason FROM decisions WHERE ${where("decided_at")}`);
    const alerts = await rows(
      `SELECT type, (extract(epoch FROM delivered_at - created_at) * 1000)::int AS ms FROM alerts WHERE ${where("created_at")}`,
    );
    const latency = stats(decisions.map((d) => d.latency_ms));
    const over = decisions.filter((d) => d.latency_ms >= LIMIT_MS).length;
    const delivery = stats(alerts.filter((a) => a.ms !== null).map((a) => a.ms));
    const undelivered = alerts.filter((a) => a.ms === null).length;
    const results = {};
    for (const d of decisions) {
      const key = d.reason ? `${d.result}/${d.reason}` : d.result;
      results[key] = (results[key] ?? 0) + 1;
    }
    const types = {};
    for (const a of alerts) types[a.type] = (types[a.type] ?? 0) + 1;
    const pass = latency.n > 0 && over === 0 && undelivered === 0;
    const lines = [
      `latency: ${n} children, ${opt.minutes} min from ${new Date(start).toISOString()}`,
      `decision latency_ms: ${fmt(latency, "ms")}; ${over} at or over ${LIMIT_MS} ms`,
      `decision results: ${JSON.stringify(results)}`,
      `alert created -> delivered: ${fmt(delivery, "ms")}; ${undelivered} not delivered; types ${JSON.stringify(types)}`,
      `${pass ? "PASS" : "FAIL"} latency: p50/p95/max ${latency.p50}/${latency.p95}/${latency.max} ms vs ${LIMIT_MS} ms; delivery p50/p95/max ${delivery.p50}/${delivery.p95}/${delivery.max} ms`,
    ];
    report(outDir, "latency.txt", lines);
    console.log(lines.join("\n"));
    process.exitCode = pass ? 0 : 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
