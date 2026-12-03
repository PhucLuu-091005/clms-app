export interface Row {
  t: number;
  lat: number;
  lon: number;
}
export const SPEEDS = [1, 2, 5, 10];

// Arduino Cloud export: header `time,value`, value = CSV-quoted JSON {"lat","lon"}.
// A bad row throws: the file is test input, and skipping it would hide a broken export.
export function parseExport(text: string): Row[] {
  const lines = text.split(/\r?\n/);
  if (lines[0]?.trim() !== "time,value") throw new Error("line 1: the header must be time,value");
  const rows: Row[] = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line) continue;
    const fail = (why: string) => new Error(`line ${i + 1}: ${why}`);
    const comma = line.indexOf(",");
    const t = Date.parse(line.slice(0, comma));
    if (comma < 0 || !Number.isFinite(t)) throw fail("bad time");
    let value = line.slice(comma + 1);
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1).replaceAll('""', '"');
    let lat: unknown, lon: unknown;
    try {
      ({ lat, lon } = JSON.parse(value));
    } catch {
      throw fail("value is not JSON");
    }
    if (typeof lat !== "number" || typeof lon !== "number" || !Number.isFinite(lat) || !Number.isFinite(lon)) {
      throw fail("lat and lon must be numbers");
    }
    if (rows.length > 0 && t < rows.at(-1)!.t) throw fail("time goes back");
    rows.push({ t, lat, lon });
  }
  if (rows.length === 0) throw new Error("line 1: the file has no rows");
  return rows;
}

// One play period: from wall time `wall`, file time runs from `base` at `speed`.
interface Segment {
  wall: number;
  base: number;
  speed: number;
}

// Row i is due at start + (t_i - t_0) / speed (D1-3). The segments keep each row's due wall time
// correct across pauses and speed changes, so `recordedAt` ages like a real fix.
export function createReplay(now: () => number = Date.now) {
  let speed = 1;
  let segments: Segment[] = [];
  let pausedAt: number | undefined;
  const offset = () => {
    if (pausedAt !== undefined) return pausedAt;
    const s = segments.at(-1)!;
    return s.base + (now() - s.wall) * s.speed;
  };
  const start = (base: number) => {
    segments.push({ wall: now(), base, speed });
    pausedAt = undefined;
  };
  start(0);

  return {
    play: () => pausedAt !== undefined && start(pausedAt),
    pause: () => (pausedAt ??= offset()),
    restart: () => {
      segments = [];
      start(0);
    },
    setSpeed(next: number) {
      const at = offset();
      speed = next;
      if (pausedAt === undefined) start(at);
    },
    state: () => ({ playing: pausedAt === undefined, speed }),
    latest(rows: Row[]) {
      const elapsed = offset();
      const t0 = rows[0]!.t;
      let index = 0;
      while (index + 1 < rows.length && rows[index + 1]!.t - t0 <= elapsed) index++;
      const { lat, lon, t } = rows[index]!;
      const due = t - t0;
      const s = segments.findLast((seg) => seg.base < due) ?? segments[0]!;
      return { index, lat, lon, recordedAt: s.wall + (due - s.base) / s.speed };
    },
  };
}
