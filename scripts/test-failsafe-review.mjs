import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { checkReview, findSites } from "./failsafe-review.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const table = readFileSync(new URL("../docs/failsafe-review.md", import.meta.url), "utf8");

describe("docs/failsafe-review.md (CM-76)", () => {
  it("lists every catch, except, timeout and reject branch of the decision-path code, and each row matches its line", () => {
    assert.deepEqual(checkReview(root, table), []);
  });

  it("finds the sites of each pattern, and none in tests or comments", () => {
    const sites = findSites(root).map((s) => s.where);
    for (const where of ["worker/src/splitter.ts", "worker/src/voter.ts", "gps-adapter/src/client.ts", "checkers/b/checker_b_app.py"]) {
      assert.ok(sites.some((s) => s.startsWith(`${where}:`)), where);
    }
    assert.ok(!sites.some((s) => /\.test\.ts:|test-stub\.ts:|test_/.test(s)));
  });

  it("fails when a row is missing or no longer matches its line", () => {
    const site = findSites(root)[0].where;
    const without = table.split("\n").filter((r) => !r.startsWith(`| \`${site}\` |`)).join("\n");
    assert.match(checkReview(root, without).join("\n"), /no row/);
    const moved = table.replace(/^(\| `[^`]+:)(\d+)(` \|)/m, (_m, a, n, b) => `${a}${Number(n) + 1}${b}`);
    assert.match(checkReview(root, moved).join("\n"), /does not contain/);
  });
});
