// CM-45 (D10-3): accuracy of checkers A, B, C and of the voter on data/eval/checker-dataset.json.
// Run: node scripts/evidence/eval-checkers.ts [dataset.json]   (checker B runs on ${PYTHON:-python3}; exits 1 below the bounds)
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { check as checkA, isDegenerate } from "../../checkers/a/src/geo.ts";
import { checkCircle, checkQuad, isDegenerateQuad } from "../../checkers/c/src/geo.ts";
import { selfCheckingVote } from "../../worker/src/voter.ts";
import { DATASET_PATH, type Sample, type SampleClass } from "./make-dataset.ts";

type Answer = "INSIDE" | "OUTSIDE" | "INVALID";
const NAMES = ["A", "B", "C", "voter"] as const;
const CLASSES: SampleClass[] = ["clear", "near", "band", "boundary"];
const VOTER_MIN = 0.999;

// Each checker's own validation runs too, as its HTTP handler would: a 400 there is a wrong answer here.
function answerA({ point, area }: Sample): Answer {
  if (area.kind === "quad" && isDegenerate(area.corners)) return "INVALID";
  return checkA(point, area);
}

function answerC({ point, area }: Sample): Answer {
  if (area.kind === "circle") return checkCircle(point, area.center, area.radius_m);
  return isDegenerateQuad(area.corners) ? "INVALID" : checkQuad(point, area.corners);
}

const PYTHON_B = `
import json, sys
from checker_b import BadRequest, decide, validate
out = []
for s in json.load(sys.stdin):
    try:
        _, point, area = validate({"request_id": s["id"], "spec_version": 1, "point": s["point"], "area": s["area"]})
        out.append("INSIDE" if decide(point, area) else "OUTSIDE")
    except BadRequest:
        out.append("INVALID")
json.dump(out, sys.stdout)
`;

function answersB(samples: Sample[]): Answer[] {
  const env = { ...process.env, PYTHONPATH: fileURLToPath(new URL("../../checkers/b", import.meta.url)) };
  const run = spawnSync(process.env.PYTHON ?? "python3", ["-c", PYTHON_B], { env, input: JSON.stringify(samples), encoding: "utf8", maxBuffer: 1 << 26 });
  if (run.status !== 0) throw new Error(`checker B failed: ${run.error?.message ?? run.stderr}`);
  return JSON.parse(run.stdout);
}

export async function evaluate(samples: Sample[]) {
  const b = answersB(samples);
  const score = Object.fromEntries(NAMES.map((n) => [n, Object.fromEntries(CLASSES.map((c) => [c, { right: 0, total: 0 }]))]));
  const failures: string[] = [];
  for (const [i, s] of samples.entries()) {
    const votes = { A: answerA(s), B: b[i]!, C: answerC(s) };
    const decision = await selfCheckingVote(votes);
    for (const [name, answer] of [...Object.entries(votes), ["voter", decision.result]]) {
      const cell = score[name!]![s.class]!;
      cell.total++;
      if (answer === s.expected) cell.right++;
      // checker-spec.md lets checkers disagree only 0.01 to 0.5 m from the boundary; the voter is judged on every class.
      else if (s.class !== "band") failures.push(`${s.id} (${s.class}): ${name} answered ${answer}, expected ${s.expected}`);
    }
  }
  const sum = (name: string) => CLASSES.reduce((t, c) => ({ right: t.right + score[name]![c]!.right, total: t.total + score[name]![c]!.total }), { right: 0, total: 0 });
  const voter = sum("voter");
  const voterAccuracy = voter.right / voter.total;
  if (voterAccuracy < VOTER_MIN) failures.push(`voter accuracy ${voterAccuracy} below ${VOTER_MIN}`);
  const pct = ({ right, total }: { right: number; total: number }) => `${right}/${total} ${((100 * right) / total).toFixed(2)} %`.padEnd(20);
  const table = [
    `| ${"".padEnd(6)} | ${CLASSES.map((c) => c.padEnd(20)).join(" | ")} | ${"all".padEnd(20)} |`,
    ...NAMES.map((n) => `| ${n.padEnd(6)} | ${CLASSES.map((c) => pct(score[n]![c]!)).join(" | ")} | ${pct(sum(n))} |`),
  ].join("\n");
  return { table, failures, voterAccuracy };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { samples } = JSON.parse(readFileSync(process.argv[2] ?? DATASET_PATH, "utf8")) as { samples: Sample[] };
  const count = (c: SampleClass) => samples.filter((s) => s.class === c).length;
  console.log(`${samples.length} samples: ${CLASSES.map((c) => `${c} ${count(c)}`).join(", ")}`);
  const { table, failures } = await evaluate(samples);
  console.log(table);
  for (const f of failures) console.error(`FAIL ${f}`);
  process.exitCode = failures.length ? 1 : 0;
}
