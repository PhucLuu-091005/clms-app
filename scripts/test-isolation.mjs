import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { checkIsolation } from "./check-isolation.mjs";

const roots = [];

function repo(files) {
  const root = mkdtempSync(join(tmpdir(), "isolation-"));
  roots.push(root);
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
  return root;
}

afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

const pkg = (name) => JSON.stringify({ name });

describe("checkIsolation", () => {
  it("passes when every guarded package only imports its own files and third parties", () => {
    const root = repo({
      "checkers/a/package.json": pkg("@clms/checker-a"),
      "checkers/a/src/index.ts": 'import { helper } from "./helper.js";\nimport fs from "node:fs";\n',
      "checkers/a/src/helper.ts": "export const helper = 1;\n",
      "checkers/b/checker_b.py": "import json\nfrom checker_b_helpers import x\n",
      "checkers/b/checker_b_helpers.py": "x = 1\n",
      "watchdog/heartbeat.py": "import os\n",
      "server/src/index.ts": 'import "../../checkers/a/src/index.js";\n',
    });
    assert.deepEqual(checkIsolation(root), []);
  });

  it("fails on a relative TS import from another checker", () => {
    const root = repo({
      "checkers/a/src/index.ts": "export const a = 1;\n",
      "checkers/c/package.json": pkg("@clms/checker-c"),
      "checkers/c/src/index.ts": 'import { a } from "../../a/src/index.js";\n',
    });
    const v = checkIsolation(root);
    assert.equal(v.length, 1);
    assert.match(v[0].file, /checkers\/c\/src\/index\.ts$/);
    assert.equal(v[0].importPath, "../../a/src/index.js");
  });

  it("fails on an @clms/server import", () => {
    const root = repo({
      "checkers/a/package.json": pkg("@clms/checker-a"),
      "checkers/a/src/index.ts": 'import { x } from "@clms/server";\n',
    });
    const v = checkIsolation(root);
    assert.equal(v.length, 1);
    assert.equal(v[0].importPath, "@clms/server");
  });

  it("fails on require and dynamic import of @clms/shared", () => {
    const root = repo({
      "checkers/c/src/a.js": 'const s = require("@clms/shared");\n',
      "checkers/c/src/b.js": 'const s = await import("@clms/worker");\n',
    });
    assert.equal(checkIsolation(root).length, 2);
  });

  it("fails when the Python watchdog imports a checker", () => {
    const root = repo({
      "checkers/b/checker_b.py": "X = 1\n",
      "watchdog/heartbeat.py": "from checker_b import X\n",
    });
    const v = checkIsolation(root);
    assert.equal(v.length, 1);
    assert.match(v[0].file, /watchdog\/heartbeat\.py$/);
    assert.equal(v[0].importPath, "checker_b");
  });

  it("fails on a Python sys.path trick that leaves the package folder", () => {
    const root = repo({
      "checkers/b/checker_b.py": 'import sys\nsys.path.append("../../server")\n',
    });
    const v = checkIsolation(root);
    assert.equal(v.length, 1);
    assert.equal(v[0].importPath, "sys.path");
  });

  it("fails when Python imports the server package", () => {
    const root = repo({ "watchdog/heartbeat.py": "import server.app\n" });
    assert.equal(checkIsolation(root).length, 1);
  });

  it("fails on JS template literal, export-from, import-equals, require.resolve and absolute specifiers", () => {
    const root = repo({
      "checkers/a/t.js": "const s = await import(`@clms/shared`);\n",
      "checkers/a/r.ts": 'export * from "@clms/server";\n',
      "checkers/a/e.ts": 'import x = require("@clms/worker");\n',
      "checkers/a/q.js": 'require.resolve("@clms/shared");\n',
      "checkers/a/abs.js": 'import "/repo/server/src/index.js";\n',
    });
    assert.equal(checkIsolation(root).length, 5);
  });

  it("fails on any sys.path change in a guarded Python file", () => {
    const root = repo({
      "checkers/b/a.py": 'import sys\nfrom pathlib import Path\nsys.path.append(str(Path(__file__).parents[1] / "x"))\n',
      "checkers/b/b.py": 'import sys, os\nP = os.path.join("..", "x")\nsys.path.insert(0, P)\n',
    });
    assert.equal(checkIsolation(root).length, 2);
  });

  it("fails when Python imports a module that another guarded folder owns", () => {
    const root = repo({
      "checkers/b/app.py": "X = 1\n",
      "watchdog/heartbeat.py": "import app\n",
    });
    const v = checkIsolation(root);
    assert.equal(v.length, 1);
    assert.equal(v[0].importPath, "app");
  });

  it("fails on dynamic and compound Python imports", () => {
    const root = repo({
      "watchdog/a.py": 'import importlib\nimportlib.import_module("server")\n',
      "watchdog/b.py": '__import__("checker_b")\n',
      "watchdog/c.py": "import os; import shared\n",
      "watchdog/d.py": "try: import worker\nexcept ImportError: pass\n",
    });
    assert.equal(checkIsolation(root).length, 4);
  });

  it("ignores node_modules, dist and __pycache__", () => {
    const root = repo({
      "checkers/a/node_modules/x/index.js": 'require("@clms/server");\n',
      "checkers/a/dist/index.js": 'import "@clms/shared";\n',
      "watchdog/__pycache__/x.py": "import server\n",
    });
    assert.deepEqual(checkIsolation(root), []);
  });
});
