// CM-76 (D10-5): every error, timeout and reject branch of the decision-path code must have a row in
// docs/failsafe-review.md that says where it leads. Run: node scripts/failsafe-review.mjs [table.md]
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const DIRS = ["worker/src", "gps-adapter/src", "checkers/a/src", "checkers/b", "checkers/c/src"];
const SKIP_DIRS = new Set(["node_modules", ".venv", "__pycache__"]);
const TEST_FILE = /\.test\.ts$|^test[-_]/;
const COMMENT = /^\s*(\/\/|\*|\/\*|#)/;
const TS_SITE = /\bcatch\b|\bsetTimeout\(|AbortSignal\.timeout\(|_timeout\b|TimeoutMillis\b|\breject\(|, reject\)|"rejected"|\.then\(|\.on\("error"|\.status [!=]==|!res\.ok|> MAX_BODY/;
const PY_SITE = /\bexcept\b|\btimeout\b|> MAX_BODY/;
// | `file:line` | `code on that line` | outcome |   (a | inside the code cell is written \|)
const ROW = /^\| `([^`]+):(\d+)` \| `((?:[^`\\]|\\.)*)` \|/;

function* files(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) yield* files(full);
    else if (!TEST_FILE.test(entry.name) && /\.(ts|py)$/.test(entry.name)) yield full;
  }
}

export function findSites(root) {
  const sites = [];
  for (const dir of DIRS) {
    for (const file of files(join(root, dir))) {
      const pattern = file.endsWith(".py") ? PY_SITE : TS_SITE;
      readFileSync(file, "utf8")
        .split("\n")
        .forEach((line, i) => {
          if (!COMMENT.test(line) && pattern.test(line)) sites.push({ where: `${relative(root, file).split(sep).join("/")}:${i + 1}`, line });
        });
    }
  }
  return sites;
}

export function checkReview(root, table) {
  const rows = new Map();
  for (const text of table.split("\n")) {
    const m = ROW.exec(text);
    if (m) rows.set(`${m[1]}:${m[2]}`, { file: m[1], line: Number(m[2]), code: m[3].replaceAll("\\|", "|") });
  }
  const problems = findSites(root)
    .filter((s) => !rows.has(s.where))
    .map((s) => `${s.where} has no row: ${s.line.trim()}`);
  for (const [where, row] of rows) {
    let line;
    try {
      line = readFileSync(join(root, row.file), "utf8").split("\n")[row.line - 1];
    } catch {
      line = undefined;
    }
    if (!line?.includes(row.code)) problems.push(`${where} does not contain \`${row.code}\` (now: ${line?.trim() ?? "no such line"})`);
  }
  return problems;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const problems = checkReview(root, readFileSync(process.argv[2] ?? join(root, "docs/failsafe-review.md"), "utf8"));
  for (const p of problems) console.error(p);
  if (problems.length) process.exit(1);
  console.log("failsafe review table matches the code");
}
