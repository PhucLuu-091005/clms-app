// CM-77 (D10-9): replays exports with signal gaps and times each SIGNAL_LOST from the last fix before the gap to its
// delivery to the page (the probe socket). Usage: node scripts/evidence/signal-lost.mjs <out-dir> [--devices a,b] [--minutes n]
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseExport } from "../../gps-cloud/src/replay.ts";
import { args, BIG_AREA, compose, dbNow, gpsControl, report, ROOT, rows, session, sleep } from "./probe.mjs";

// CM-77 AC: every SIGNAL_LOST reaches the page within 65 s of the last fix.
export const LIMIT_S = 65;
// CM-77 AC 8.
export const MIN_TRIALS = 50;
const DEFAULT_DEVICES = "gap-1,gap-2,gap-3,gap-4,gap-5";

// A gap longer than the limit must give a SIGNAL_LOST before it ends; a shorter one may give none.
export function findGaps(exportRows, minS = LIMIT_S) {
  const t0 = exportRows[0].t;
  const gaps = [];
  for (let i = 1; i < exportRows.length; i++) {
    if (exportRows[i].t - exportRows[i - 1].t > minS * 1000) {
      gaps.push({ fromS: (exportRows[i - 1].t - t0) / 1000, toS: (exportRows[i].t - t0) / 1000 });
    }
  }
  return gaps;
}

// Matches each gap to the alert raised in it; a gap without a delivered alert within the limit fails.
export function scoreTrials(gaps, alerts, startMs) {
  return gaps.map((gap) => {
    const from = startMs + gap.fromS * 1000;
    const alert = alerts.find((a) => a.created >= from && a.created <= startMs + gap.toS * 1000 + 10_000);
    const seconds = alert?.delivered && alert.last_fix ? (alert.delivered - alert.last_fix) / 1000 : null;
    return { ...gap, seconds, pass: seconds !== null && seconds <= LIMIT_S };
  });
}

// A run cut short by --devices or --minutes is judged on its own trials only, and says so.
export function verdict(trials, partial) {
  const pass = trials.length > 0 && trials.every((t) => t.pass);
  if (partial) return { pass, note: "partial run" };
  if (trials.length < MIN_TRIALS) return { pass: false, note: `AC 8 needs >= ${MIN_TRIALS} trials` };
  return { pass, note: "" };
}

// gps-cloud matches device ids without case; the path stays as written, for a case-sensitive file system.
export function deviceFiles(spec) {
  return Object.fromEntries(
    spec.split(",").map((e) => {
      const [id, file] = e.split("=");
      return [id.trim().toLowerCase(), file?.trim()];
    }),
  );
}

async function main() {
  const opt = args(process.argv.slice(2), { devices: DEFAULT_DEVICES });
  const outDir = opt._[0];
  if (!outDir) throw new Error("usage: signal-lost.mjs <out-dir> [--devices a,b] [--minutes n]");
  const config = JSON.parse(await compose("config", "--format", "json"));
  const files = deviceFiles(config.services["gps-cloud"].environment.GPS_CLOUD_DEVICES);
  const devices = opt.devices.split(",").map((d) => d.trim().toLowerCase());
  const gapsOf = {};
  for (const d of devices) {
    if (!files[d]) throw new Error(`gps-cloud has no device ${d}: add it to GPS_CLOUD_DEVICES`);
    const exportRows = parseExport(readFileSync(join(ROOT, files[d]), "utf8"));
    gapsOf[d] = { gaps: findGaps(exportRows), lengthS: (exportRows.at(-1).t - exportRows[0].t) / 1000 };
  }
  const runS = Math.min(opt.minutes ? Number(opt.minutes) * 60 : Infinity, ...devices.map((d) => gapsOf[d].lengthS));

  const s = await session();
  const children = {};
  let probe;
  try {
    await run();
  } finally {
    probe?.close();
    for (const id of Object.values(children)) {
      await s.must("PUT", `/children/${id}/monitoring`, { enabled: false }).catch((err) => console.error(`monitoring off: ${err.message}`));
    }
  }

  async function run() {
    for (const d of devices) {
      children[d] = await s.ensureChild(`Signal ${d}`, d, BIG_AREA);
      // A fresh session per run, so no episode of an earlier run stays open.
      await s.must("PUT", `/children/${children[d]}/monitoring`, { enabled: false });
    }
    probe = s.probe();
    await gpsControl({ action: "restart", fault: "none", speed: 1 });
    const start = await dbNow();
    for (const d of devices) await s.must("PUT", `/children/${children[d]}/monitoring`, { enabled: true });
    console.log(`replay restarted; running ${Math.round(runS)} s on ${devices.join(", ")}`);

    const ids = `'{${Object.values(children).join(",")}}'::uuid[]`;
    // received_at, not recorded_at: a fix after the gap can carry a time before the alert but be stored after it.
    const alertsSql = `SELECT a.child_id, extract(epoch FROM a.created_at) * 1000 AS created,
        extract(epoch FROM a.delivered_at) * 1000 AS delivered,
        (SELECT extract(epoch FROM max(f.recorded_at)) * 1000 FROM location_fixes f
          WHERE f.child_id = a.child_id AND f.received_at < a.created_at) AS last_fix
      FROM alerts a WHERE a.type = 'SIGNAL_LOST' AND a.child_id = ANY(${ids}) AND a.created_at >= to_timestamp(${start / 1000})
      ORDER BY a.created_at`;
    const seen = new Set();
    while (Date.now() - start < runS * 1000) {
      await sleep(5000);
      for (const a of await rows(alertsSql).catch(() => [])) {
        const key = `${a.child_id}@${a.created}`;
        if (!a.delivered || seen.has(key)) continue;
        seen.add(key);
        console.log(`SIGNAL_LOST ${Object.keys(children).find((d) => children[d] === a.child_id)}: ${((a.delivered - a.last_fix) / 1000).toFixed(1)} s`);
      }
    }

    const alerts = await rows(alertsSql);
    const lines = [`signal-lost: replay start ${new Date(start).toISOString()}, run ${Math.round(runS)} s, limit ${LIMIT_S} s`, "device | gap from-to s | trial s | result"];
    const all = [];
    for (const d of devices) {
      // Only gaps whose limit passed before the end of the run count.
      const due = gapsOf[d].gaps.filter((g) => g.fromS + LIMIT_S + 5 < runS);
      const trials = scoreTrials(due, alerts.filter((a) => a.child_id === children[d]), start);
      for (const t of trials) lines.push(`${d} | ${t.fromS.toFixed(1)}-${t.toS.toFixed(1)} | ${t.seconds?.toFixed(1) ?? "none"} | ${t.pass ? "PASS" : "FAIL"}`);
      all.push(...trials);
    }
    const times = all.map((t) => t.seconds).filter((x) => x !== null).sort((a, b) => a - b);
    const failed = all.filter((t) => !t.pass).length;
    const result = verdict(all, opt.minutes !== undefined || opt.devices !== DEFAULT_DEVICES);
    const summary = `${result.pass ? "PASS" : "FAIL"} signal-lost: ${all.length} trials, ${failed} failed, max ${times.at(-1)?.toFixed(1) ?? "-"} s, median ${times[Math.floor((times.length - 1) / 2)]?.toFixed(1) ?? "-"} s (limit ${LIMIT_S} s)${result.note ? `; ${result.note}` : ""}`;
    lines.push(summary);
    report(outDir, "signal-lost.txt", lines);
    console.log(lines.slice(1).join("\n"));
    process.exitCode = result.pass ? 0 : 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
